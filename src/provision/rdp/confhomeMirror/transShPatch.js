'use strict';

// Per-order Windows finalizer assets. The PowerShell payload is deliberately
// stored in a separate file: embedding it in `powershell -EncodedCommand`
// exceeds cmd.exe's command-line limit and can silently truncate the script.
const BAT_FILENAME = 'windows-rdp-finalize.bat';
const PS1_FILENAME = 'windows-rdp-finalize.ps1';
const PATCH_MARKER = 'PATCH-MARKER:windows-rdp-finalize-v3-after-network';

// Inject at the LAST safe point inside modify_windows(): immediately before
// upstream chooses SetupComplete vs machine-startup GPO. At this point all
// resize/network/password helper BATs have already been appended to `bats`.
// This ordering is critical: the old patch inserted the callback finalizer
// before windows-set-netconf-*.bat, creating a deadlock where the finalizer
// waited for internet while SetupComplete had not run the network script yet.
const FINAL_INSERT_ANCHOR_RE = /(^[ \t]*if\s+\$use_gpo;\s*then\s*$)/m;

function functionSlice(text, name) {
  const start = text.indexOf(`${name}() {`);
  if (start < 0) return null;
  const tail = text.slice(start);
  const close = /^}\s*$/m.exec(tail);
  if (!close) return null;
  const end = start + close.index + close[0].length;
  return { start, end, body: text.slice(start, end) };
}

function buildInsertedBlock(indent) {
  return (
    `${indent}# Per-order Windows RDP credential/service finalizer (local mirror)\n` +
    `${indent}# ${PATCH_MARKER}\n` +
    `${indent}download $confhome/${PS1_FILENAME} $os_dir/${PS1_FILENAME}\n` +
    `${indent}download $confhome/${BAT_FILENAME} $os_dir/${BAT_FILENAME}\n` +
    `${indent}bats="$bats ${BAT_FILENAME}"\n\n`
  );
}

function applyRdpCompatPatch(transShText) {
  if (typeof transShText !== 'string') {
    return { patched: transShText, applied: false, reason: 'upstream trans.sh is not text' };
  }
  if (transShText.includes(PATCH_MARKER)) {
    return { patched: transShText, applied: true, reason: 'already patched (v3 marker present)' };
  }

  const fn = functionSlice(transShText, 'modify_windows');
  if (!fn) {
    return { patched: transShText, applied: false, reason: 'modify_windows() not found or could not be bounded' };
  }
  if (!fn.body.includes('windows-set-netconf-') || !fn.body.includes('if $use_gpo; then')) {
    return {
      patched: transShText,
      applied: false,
      reason: 'safe final insertion anchor missing (network configuration / use_gpo block not found)',
    };
  }

  const match = FINAL_INSERT_ANCHOR_RE.exec(fn.body);
  if (!match) {
    return { patched: transShText, applied: false, reason: 'if $use_gpo anchor not found inside modify_windows()' };
  }
  const indent = (/^([ \t]*)/.exec(match[1]) || [null, '    '])[1];
  const localInsertAt = match.index;
  const globalInsertAt = fn.start + localInsertAt;
  const patched = transShText.slice(0, globalInsertAt)
    + buildInsertedBlock(indent)
    + transShText.slice(globalInsertAt);

  // Postcondition: finalizer MUST be after every generated network BAT and
  // before the SetupComplete/GPO dispatch. If this invariant is not true,
  // refuse to serve the patched installer rather than risking another paid
  // provisioning attempt with an unreachable callback.
  const patchedFn = functionSlice(patched, 'modify_windows');
  const idxNetwork = patchedFn && patchedFn.body.lastIndexOf('windows-set-netconf-');
  const idxPs1 = patchedFn && patchedFn.body.indexOf(PS1_FILENAME);
  const idxBat = patchedFn && patchedFn.body.indexOf(BAT_FILENAME);
  const idxGpo = patchedFn && patchedFn.body.indexOf('if $use_gpo; then');
  if (!patchedFn || idxNetwork < 0 || idxPs1 <= idxNetwork || idxBat <= idxPs1 || idxGpo <= idxBat) {
    return {
      patched: transShText,
      applied: false,
      reason: 'postcondition failed: finalizer is not after network scripts and before SetupComplete/GPO dispatch',
    };
  }

  return {
    patched,
    applied: true,
    reason: 'inserted non-blocking finalizer after all network/config BATs',
  };
}

module.exports = { BAT_FILENAME, PS1_FILENAME, PATCH_MARKER, applyRdpCompatPatch };
