const windowsInstaller = require('./windowsInstaller');
const linuxInstaller = require('./linuxInstaller');

function validHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

function isWindowsEntrySelectable(entry) {
  if (!entry) return false;
  const envUrl = String(process.env[entry.isoEnv] || '').trim();
  if (envUrl) {
    if (!validHttpUrl(envUrl)) return false;
    if (entry.requiresExplicitImageName) {
      return Boolean(entry.imageEnv && String(process.env[entry.imageEnv] || '').trim());
    }
    return true;
  }
  return Boolean(entry.archiveId) && !entry.requiresExplicitIso;
}

function selectableWindowsVersions(configured = []) {
  const labels = Array.isArray(configured) ? configured : [];
  const seen = new Set();
  return labels.filter((label) => {
    const entry = windowsInstaller.resolveEntry(label);
    if (!entry || !isWindowsEntrySelectable(entry)) return false;
    const key = entry.displayName.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function selectableLinuxVersions(configured = []) {
  const labels = Array.isArray(configured) ? configured : [];
  const seen = new Set();
  return labels.filter((label) => {
    let target;
    try { target = linuxInstaller.resolveLinuxTarget(label); } catch (_) { return false; }
    const key = target.displayName.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function preflightSelectedRdpOs({ osType, osVersion }) {
  if (String(osType).toLowerCase() === 'linux') {
    return { type: 'linux', target: linuxInstaller.resolveLinuxTarget(osVersion) };
  }
  return { type: 'windows', target: await windowsInstaller.resolveWindowsTarget(osVersion) };
}

module.exports = {
  isWindowsEntrySelectable,
  selectableWindowsVersions,
  selectableLinuxVersions,
  preflightSelectedRdpOs,
};
