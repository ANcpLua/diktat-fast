'use strict';
const $ = id => document.getElementById(id);
let current = { phase: 'Ready' };
function render(data) {
  current = data; document.body.dataset.phase = data.phase;
  $('phase').textContent = data.phase; $('detail').textContent = data.detail;
  $('language').textContent = data.language;
  $('destination').hidden = !data.autoInsert;
  $('destination').textContent = data.destinationReady ? '✓ Text box ready' : 'Click where you want your words';
  $('destination').classList.toggle('ready', Boolean(data.destinationReady));
  $('words').textContent = data.text || (data.paused ? 'Your draft is waiting here.' : 'Your words will appear here.');
  $('words').scrollTop = $('words').scrollHeight;
  const ready = data.phase === 'Ready';
  $('primary').textContent = ready ? 'Start' : data.phase === 'Paused' ? 'Resume' : data.phase === 'Listening' ? 'Pause' : 'Please wait…';
  $('primary').disabled = !(ready || (data.captureReady && ['Listening', 'Paused'].includes(data.phase)));
  $('stop').disabled = !data.recording || data.phase === 'Finishing';
  $('stop').textContent = data.autoInsert ? 'Stop & Insert' : 'Stop & Save';
  $('stop-send').disabled = !data.autoInsert || !data.recording || data.phase === 'Finishing' || !data.sendApp;
  $('stop-send').textContent = data.sendApp === 'Ghostty' ? 'Stop, Insert & Run' : 'Stop, Insert & Send';
  $('stop-send').title = data.sendApp ? `Immediately submit in ${data.sendApp}. Use Stop & Insert to review first.` : 'Available while recording into ChatGPT, Claude, or Ghostty.';
  $('copy').disabled = !data.canCopy;
  $('copy').textContent = data.autoInsert ? 'Insert saved words' : 'Copy text';
  const level = Math.round((data.level || 0) * 100); $('level').style.width = level + '%'; $('meter').setAttribute('aria-valuenow', level);
  $('limit').textContent = data.liveMode ? 'Live sessions: 2 minutes, including pauses.' : 'Recordings: up to 10 minutes, including pauses.';
}
async function command(action) {
  try { await window.hud.command(action); }
  catch (error) { $('detail').textContent = error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''); }
}
$('primary').onclick = () => command(current.phase === 'Ready' ? 'start' : current.paused ? 'resume' : 'pause');
for (const action of ['stop', 'stop-send', 'open', 'hide']) $(action).onclick = () => command(action);
$('copy').onclick = () => command(current.autoInsert ? 'insert' : 'copy');
window.hud.onUpdate(render); window.hud.snapshot().then(render);
