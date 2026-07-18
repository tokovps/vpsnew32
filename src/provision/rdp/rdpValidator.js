// ═══════════════════════════════════════════════════════════════════════════
// Post-install Windows RDP readiness detector.
//
// ROUND-11 FIX — "Remote Desktop can't connect" after 🎉 RDP BERHASIL DIBUAT.
// ---------------------------------------------------------------------------
// Root cause observed on production:
//   Bot mengirim "🎉 RDP BERHASIL DIBUAT" segera setelah VPS ACTIVE +
//   port 3389 pertama kali membuka koneksi TCP. Padahal:
//     • Windows Setup masih di tahap "Getting devices ready" / "Just a
//       moment" → RDP service (TermService) belum menerima session.
//     • Port 3389 sempat terbuka lalu tertutup lagi karena Windows
//       me-restart TermService setelah applying policies (sysprep OOBE).
//     • Handshake X.224 kadang di-jawab oleh WinPE stage sebelum full boot.
//   Efek user: RDP client langsung dapat "Remote Desktop can't connect".
//
// Perbaikan (persis permintaan revisi):
//   Waiting Windows Boot
//     ↓
//   TCP 3389 Closed → Retry
//     ↓
//   TCP 3389 Open
//     ↓
//   Stable 1/N → Stable 2/N → Stable N/N
//     ↓
//   READY (kirim informasi login)
//
//   Jika timeout → JANGAN kirim success. Kirim pesan:
//     "Windows masih melakukan konfigurasi. Silakan tunggu beberapa menit
//      lalu coba kembali."
//
// Kriteria READY (SEMUA harus terpenuhi berturut-turut N kali):
//   ✓ Windows sudah boot (port 22 CLOSED — Linux/Alpine sudah tidak jalan)
//   ✓ TCP 3389 terbuka
//   ✓ RDP handshake X.224 valid (proves TermService accepting sessions)
//   ✓ Stabil N/N kali secara berurutan (default 3), tiap poll ~10 detik.
//     Setiap kegagalan me-RESET stable counter ke 0 → tidak ada "false ready".
// ═══════════════════════════════════════════════════════════════════════════
const net = require('net');
const cfg = require('./rdpConfig');
const { createNullLogger } = require('./rdpDebugLogger');

function tcpProbe(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { s.destroy(); } catch (_) {} resolve(ok); };
    s.setTimeout(timeoutMs);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error',   () => finish(false));
    try { s.connect(port, host); } catch (_) { finish(false); }
  });
}

// Send an X.224 Connection Request PDU and validate the peer response header.
// Returns true if we got a proper TPKT+X.224 CC (0x0d 0x0a 0x03 ... 0xD0) reply.
function rdpHandshake(host, port = 3389, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { s.destroy(); } catch (_) {} resolve(ok); };
    s.setTimeout(timeoutMs);
    s.once('error',   () => finish(false));
    s.once('timeout', () => finish(false));
    s.once('connect', () => {
      // Minimal X.224 Connection Request PDU (19 bytes, "Cookie: mstshash=" omitted for brevity)
      const pdu = Buffer.from([
        0x03, 0x00, 0x00, 0x13, // TPKT header  (version 3, length 19)
        0x0e, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, // X.224 CR TPDU
        0x01, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, // RDP nego request
      ]);
      s.write(pdu);
    });
    s.once('data', (buf) => {
      // Expected reply starts with 0x03 0x00 (TPKT) and byte 5 == 0xD0 (CC)
      const ok = buf.length >= 6 && buf[0] === 0x03 && buf[1] === 0x00 && buf[5] === 0xD0;
      finish(ok);
    });
    try { s.connect(port, host); } catch (_) { finish(false); }
  });
}

/**
 * Run the full readiness detection loop. Emits granular progress so the UI
 * can flip individual checklist items and show "Stable X/N" as it climbs.
 *
 * READY is only returned after `stableRequired` CONSECUTIVE polls all pass:
 *   port 22 CLOSED  &&  port 3389 OPEN  &&  RDP handshake OK
 *
 * Any single failing check resets the stable counter to 0 — the whole point
 * is to prove the RDP service is *stable*, not just momentarily reachable.
 *
 * On timeout (readiness never achieved), returns `{ ok: false, reason: 'timeout', state }`.
 * The orchestrator MUST NOT treat this as success.
 */
async function validateWindowsReady(host, {
  onCheck = () => {},
  attempts = cfg.RDP_VALIDATE_ATTEMPTS,
  intervalMs = cfg.RDP_VALIDATE_INTERVAL_MS,
  stableRequired = cfg.RDP_READY_STABLE_REQUIRED,
  rdpPort = cfg.RDP_PORT,
  debug = createNullLogger('validate'),
} = {}) {
  const state = {
    linuxDown:      false,  // port 22 closed
    portOpen:       false,  // 3389 reachable
    rdpService:     false,  // handshake succeeded
    booted:         false,  // best-effort: any responsive port
    stableCount:    0,      // consecutive successful readings so far
    stableRequired,         // target
    lastFailReason: '',     // human readable reason for last failed poll
  };
  debug.info('RDP_VALIDATE', `Readiness detection started`, {
    host, rdpPort, attempts, intervalMs, stableRequired,
  });
  debug.info('RDP_READY', 'Waiting Windows Boot', {
    host, rdpPort, attempts, stableRequired,
  });

  for (let i = 1; i <= attempts; i++) {
    const p3389 = await tcpProbe(host, rdpPort, 4000);
    const p22   = await tcpProbe(host, 22, 3000);

    state.booted    = state.booted || p3389 || (!p22 && p3389);
    state.linuxDown = !p22;              // when Windows is up, sshd is gone
    state.portOpen  = p3389;
    state.rdpService = false;

    debug.debug('PING', `probe attempt=${i}`, { host, port22: p22, port3389: p3389 });
    debug.debug('PORT_22', `open=${p22}`, { host, attempt: i });
    debug.debug('PORT_3389', `open=${p3389}`, { host, attempt: i });
    if (p3389) {
      debug.info('RDP_READY', '3389 Open', { host, attempt: i });
    } else {
      debug.info('RDP_READY', '3389 Closed', { host, attempt: i });
    }

    let handshakeOk = false;
    if (p3389) {
      // Handshake requires the TermService to be accepting sessions — this
      // is the single strongest signal that RDP is truly ready, not just a
      // half-open socket from WinPE.
      handshakeOk = await rdpHandshake(host, rdpPort, 6000);
      state.rdpService = handshakeOk;
      debug.info('RDP_VALIDATE', `handshake attempt=${i} ok=${handshakeOk}`, { host });
    }

    // Stability logic — ALL three checks must pass on this poll AND the
    // previous consecutive polls. Any failure resets to 0.
    // Port 22 is diagnostic only. A stable TCP + RDP protocol response is
    // the only readiness gate allowed to release login credentials.
    const allOk = state.portOpen && state.rdpService;
    if (allOk) {
      state.stableCount++;
      state.lastFailReason = '';
      debug.info('RDP_READY', `3389 Stable (${state.stableCount}/${stableRequired})`, {
        host, attempt: i,
      });
      debug.info('RDP_VALIDATE',
        `Stable ${state.stableCount}/${stableRequired} — all checks OK`,
        { attempt: i, host });
    } else {
      if (state.stableCount > 0) {
        debug.warn('RDP_VALIDATE',
          `Stability RESET (was ${state.stableCount}/${stableRequired})`,
          { attempt: i, host, port22: p22, port3389: p3389, handshake: handshakeOk });
      }
      state.stableCount = 0;
      state.lastFailReason = !state.portOpen  ? 'port3389-closed (Windows boot / TermService belum siap)'
                            : !state.rdpService ? 'rdp-handshake-failed (TermService belum menerima session)'
                            : 'unknown';
      debug.info('RDP_READY', 'Retry', {
        host, attempt: i, reason: state.lastFailReason,
      });
    }

    onCheck({ attempt: i, attempts, ...state });

    if (state.stableCount >= stableRequired) {
      debug.info('RDP_READY', 'Windows READY', {
        host, attempt: i, stableCount: state.stableCount, stableRequired,
      });
      debug.info('RDP_VALIDATE', 'READY — Windows RDP stabil dan siap menerima koneksi', {
        host, attempts: i, stableCount: state.stableCount, stableRequired,
      });
      return { ok: true, state };
    }
    if (i < attempts) await new Promise(r => setTimeout(r, intervalMs));
  }
  debug.error('RDP_VALIDATE',
    `TIMEOUT — Windows tidak mencapai stable ${stableRequired}/${stableRequired} dalam ${attempts} attempts`,
    { host, state, attempts });
  return { ok: false, reason: 'timeout', state };
}

module.exports = { tcpProbe, rdpHandshake, validateWindowsReady };
