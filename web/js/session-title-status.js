// Settings line for Bridge auto titles: silent when fine, one line per failing device.
export function titleStatusLines(devices) {
  return (devices || []).filter(d => d.titleStatus).map(d => {
    const since = d.titleStatus.since ? new Date(d.titleStatus.since).toLocaleString() : '';
    return (d.deviceDisplayName || d.deviceName) + ': titles failing'
      + (since ? ' since ' + since : '') + ' — '
      + (d.titleStatus.error || 'unknown error').replace(/[\s.。]+$/, '')
      + '. Sessions keep their first message as the name until this is fixed.';
  });
}

export function mountSessionTitleStatus(root = document.getElementById('sessionTitleSettings')) {
  const status = root?.querySelector('.session-title-status');
  if (!status) return;
  window.api('/api/bridge/devices').then(r => {
    const lines = titleStatusLines(r.devices);
    status.classList.toggle('failing', lines.length > 0);
    status.textContent = lines.length ? lines.join('\n') : 'Working on all devices.';
  }, () => {});
}
