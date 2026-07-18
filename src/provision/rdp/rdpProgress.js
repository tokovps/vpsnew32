// ═══════════════════════════════════════════════════════════════════════════
// Single-writer progress renderer.
//
// The ONLY way to change what the user sees is `progress.setState(STATE)`.
// State is:
//   1. Persisted to Mongo (`rdpState`, `rdpStateAt`, `rdpProgressPct`).
//   2. Reflected in a single Telegram bubble via editMessage.
//
// A background "spinner ticker" runs but ONLY rotates a decorative icon;
// it never touches progress %, ETA, checklist, or state. If spinner tick
// occurs mid-transition it uses the LATEST persisted state — never stale.
//
// Progress is monotonic inside one provider attempt. A provider fallback starts
// a new attempt and intentionally resets the same Telegram card to the real phase.
// ═══════════════════════════════════════════════════════════════════════════
const Order = require('../../models/Order');
const sm = require('./rdpStateMachine');

const SPINNERS = ['⏳', '⌛', '🔄', '🟡', '🟠'];
const BAR_LEN = 20;
const TARGET_MINUTES = Math.max(5, Math.min(120, Number(process.env.RDP_TARGET_MINUTES || 25)));

function bar(pct) {
  const filled = Math.max(0, Math.min(BAR_LEN, Math.round((pct / 100) * BAR_LEN)));
  return '█'.repeat(filled) + '░'.repeat(BAR_LEN - filled);
}

function checklistLine(activeChecks, key, label) {
  const done = activeChecks.has(key);
  return `${done ? '✅' : '⬜'} ${label}`;
}

function createRdpProgress(bot, order) {
  const runtime = {
    // last rendered body — for deduplication
    lastBody: '',
    lastEditAt: 0,
    spinnerIdx: 0,
    ticker: null,
    disposed: false,
    finalBody: null,
    // subStatus is a purely informational suffix; it never changes progress %.
    subStatus: '',
    // cached description of the current state (recomputed on setState)
    current: sm.describe(order.rdpState || 'QUEUED'),
    // pct floor (monotonic inside the current attempt)
    pctFloor: Number(order.rdpProgressPct || 0),
    // One target deadline per provider attempt. State transitions must not
    // reset the countdown, otherwise the ETA looks healthy while the real
    // elapsed time keeps growing.
    attempt: Number(order.rdpAttempt || 0),
    attemptMax: Number(order.rdpAttemptMax || 0),
    attemptStartedAt: order.rdpAttemptStartedAt ? new Date(order.rdpAttemptStartedAt).getTime() : 0,
    finishBy: order.rdpFinishBy ? new Date(order.rdpFinishBy).getTime() : 0,
  };

  async function persist(state, { resetAttempt = false, attempt = 0, maxAttempts = 0 } = {}) {
    const desc = sm.describe(state);
    const now = Date.now();
    if (resetAttempt) {
      runtime.pctFloor = desc.pct;
      runtime.attempt = Number(attempt) || 1;
      runtime.attemptMax = Number(maxAttempts) || runtime.attempt;
      runtime.attemptStartedAt = now;
      runtime.finishBy = now + TARGET_MINUTES * 60 * 1000;
    } else {
      runtime.pctFloor = Math.max(runtime.pctFloor, desc.pct);
      if (!runtime.attemptStartedAt) runtime.attemptStartedAt = now;
      if (!runtime.finishBy) runtime.finishBy = runtime.attemptStartedAt + TARGET_MINUTES * 60 * 1000;
    }
    const patch = {
      rdpState: state,
      rdpStateAt: new Date(now),
      rdpProgressPct: runtime.pctFloor,
      rdpFinishBy: new Date(runtime.finishBy),
      rdpAttempt: runtime.attempt,
      rdpAttemptMax: runtime.attemptMax,
      rdpAttemptStartedAt: new Date(runtime.attemptStartedAt),
    };
    await Order.findByIdAndUpdate(order._id, { $set: patch }).catch((e) =>
      console.warn('[rdp-progress] persist state failed:', e && e.message));
    // Keep in-memory order in sync so subsequent reads (buildFailCard etc.)
    // see the latest state.
    Object.assign(order, patch);
    runtime.current = desc;
  }

  // Genuine attempt-level countdown. When the target is exceeded we show
  // the actual overrun instead of a frozen "sebentar lagi" label.
  function etaLabel() {
    if (!runtime.finishBy) return `target ± ${TARGET_MINUTES} menit`;
    const remainMs = runtime.finishBy - Date.now();
    if (remainMs <= 0) {
      const overMin = Math.max(1, Math.floor(Math.abs(remainMs) / 60000));
      return `melewati target ${overMin} menit — proses tetap dipantau`;
    }
    const remainMin = Math.max(1, Math.ceil(remainMs / 60000));
    return sm.formatEta(remainMin);
  }

  function elapsedLabel() {
    if (!runtime.attemptStartedAt) return '0 detik';
    const seconds = Math.max(0, Math.floor((Date.now() - runtime.attemptStartedAt) / 1000));
    if (seconds < 60) return `${seconds} detik`;
    return `${Math.floor(seconds / 60)} menit`;
  }

  function render() {
    const cur = runtime.current;
    const displayedPct = Math.max(cur.pct, runtime.pctFloor);
    const spinner = SPINNERS[runtime.spinnerIdx % SPINNERS.length];
    const eta = etaLabel();

    return `━━━━━━━━━━━━━━━━━━
🖥 *AUTO CREATE RDP*

\`${bar(displayedPct)}\` *${displayedPct}%*

━━━━━━━━━━━━━━━━━━
${spinner} *${cur.label}*
${runtime.subStatus ? `_${runtime.subStatus}_\n` : ''}
${runtime.attempt ? `🔁 Percobaan: *${runtime.attempt}/${runtime.attemptMax || runtime.attempt}*\n` : ''}⏱ Estimasi: *${eta}*
⏳ Berjalan: *${elapsedLabel()}*

━━━━━━━━━━━━━━━━━━
*Status:*

${checklistLine(cur.checks, 'vps_ready',         'VPS Dasar Berhasil Dibuat')}
${checklistLine(cur.checks, 'ssh_ready',         'SSH Connected')}
${checklistLine(cur.checks, 'reinstall_started', 'Installer OS/RDP Berjalan')}
${checklistLine(cur.checks, 'windows_booting',   'OS/Desktop Sedang Dipasang')}
${checklistLine(cur.checks, 'rdp_configured',    'Konfigurasi RDP')}
${checklistLine(cur.checks, 'password_generated','Kredensial Login Terverifikasi')}
${checklistLine(cur.checks, 'validation',        'Final Validation')}
━━━━━━━━━━━━━━━━━━

🧾 Invoice: \`${order.invoice}\`
📦 ${order.productName}`;
  }

  async function pushEdit(force = false) {
    if (runtime.disposed || runtime.finalBody) return;
    const body = render();
    if (!force && body === runtime.lastBody) return;
    if (!force && Date.now() - runtime.lastEditAt < 1500) return;
    runtime.lastBody = body;
    runtime.lastEditAt = Date.now();
    const chatId = order.progressChatId;
    const msgId = order.progressMessageId;
    const opts = { parse_mode: 'Markdown' };
    // ═════════════════════════════════════════════════════════════════
    // SINGLE-BUBBLE DISCIPLINE (must mirror VPS orchestrator):
    // While an anchor (chatId + msgId) exists, we only ever EDIT.
    // We DO NOT emit a fresh sendMessage on transient edit errors — that
    // is what causes the "menumpuk di layar Telegram" symptom the user
    // complained about. A new bubble is created ONLY when the anchor is
    // genuinely gone: the specific Telegram Bot API error
    //   400 Bad Request: message to edit not found
    // is the sole trigger. Every other error (rate-limit, "message is
    // not modified", flaky network) → swallow + retry on next tick.
    // ═════════════════════════════════════════════════════════════════
    const isAnchorLostErr = (err) => {
      if (!err) return false;
      const d = String(err.description || err.message || '');
      return /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(d);
    };
    if (chatId && msgId) {
      // Try caption first (payment card is a photo caption on many flows).
      try {
        await bot.telegram.editMessageCaption(chatId, msgId, undefined, body, opts);
        return;
      } catch (err) {
        if (isAnchorLostErr(err)) {
          // fallthrough → re-anchor via sendMessage
        } else {
          // Caption edit failed for a non-fatal reason (e.g. anchor is a text
          // message, not a photo). Try text edit next.
          try {
            await bot.telegram.editMessageText(chatId, msgId, undefined, body, opts);
            return;
          } catch (err2) {
            if (isAnchorLostErr(err2)) {
              // fallthrough → re-anchor via sendMessage
            } else {
              // Both edits failed non-fatally (e.g. "not modified", rate-limit).
              // Swallow + let next tick retry. NEVER sendMessage here.
              return;
            }
          }
        }
      }
    }
    // Anchor is missing or truly gone — emit ONE fresh bubble and re-anchor.
    try {
      const m = await bot.telegram.sendMessage(order.userId, body, opts);
      order.progressChatId = m.chat.id;
      order.progressMessageId = m.message_id;
      await Order.findByIdAndUpdate(order._id, {
        $set: { progressChatId: m.chat.id, progressMessageId: m.message_id },
      });
    } catch (e) {
      console.warn('[rdp-progress] re-anchor failed:', e && (e.description || e.message));
    }
  }

  function startTicker() {
    if (runtime.ticker) return;
    // Spinner ONLY rotates the icon char. It never touches pct/ETA/checks.
    runtime.ticker = setInterval(() => {
      runtime.spinnerIdx++;
      pushEdit();
    }, 8000);
  }

  return {
    /** Start a new provider attempt on the same Telegram message. Unlike an
     * ordinary state transition this intentionally resets the per-attempt
     * progress/ETA so the UI reflects the real pipeline after a fallback. */
    async beginAttempt(attempt, maxAttempts) {
      await persist('PROVIDER_SELECTING', { resetAttempt: true, attempt, maxAttempts });
      runtime.subStatus = `Mencari provider kompatibel (${attempt}/${maxAttempts})`;
      await pushEdit(true);
      startTicker();
    },
    /** Transition inside the current provider attempt. Lower-state transitions
     * are rejected; beginAttempt() is the only controlled reset path. */
    async setState(state) {
      if (!sm.isValidState(state)) {
        console.warn('[rdp-progress] invalid state:', state);
        return;
      }
      const curr = runtime.current && runtime.current.state;
      if (!sm.canAdvance(curr, state)) {
        console.warn(`[rdp-progress] REGRESSIVE state transition IGNORED: ${curr} → ${state}`);
        return;
      }
      await persist(state);
      runtime.subStatus = '';
      await pushEdit(true);
      startTicker();
    },
    /** Purely informational sub-status text. Does NOT alter state/pct/ETA. */
    setSubStatus(text) {
      runtime.subStatus = String(text || '').slice(0, 200);
      pushEdit();
    },
    /** Current state (from in-memory cache — matches DB after last transition). */
    currentState() { return runtime.current.state; },
    /** Final terminal edit — turns off ticker and locks the bubble. */
    async finalize(finalBody) {
      runtime.finalBody = finalBody;
      runtime.disposed = true;
      if (runtime.ticker) { clearInterval(runtime.ticker); runtime.ticker = null; }
      const chatId = order.progressChatId;
      const msgId = order.progressMessageId;
      const opts = { parse_mode: 'Markdown' };
      const isAnchorLostErr = (err) => {
        if (!err) return false;
        const d = String(err.description || err.message || '');
        return /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(d);
      };
      if (chatId && msgId) {
        try {
          await bot.telegram.editMessageCaption(chatId, msgId, undefined, finalBody, opts);
          return;
        } catch (err) {
          if (!isAnchorLostErr(err)) {
            try {
              await bot.telegram.editMessageText(chatId, msgId, undefined, finalBody, opts);
              return;
            } catch (err2) {
              if (!isAnchorLostErr(err2)) {
                // Final card cannot be delivered by editing — try ONE re-anchor.
              }
            }
          }
        }
      }
      try {
        await bot.telegram.sendMessage(order.userId, finalBody, opts);
      } catch (e) {
        console.error('[rdp-progress] finalize failed:', e && (e.description || e.message));
      }
    },
    dispose() {
      runtime.disposed = true;
      if (runtime.ticker) { clearInterval(runtime.ticker); runtime.ticker = null; }
    },
  };
}

module.exports = { createRdpProgress };
