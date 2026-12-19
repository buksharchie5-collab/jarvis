'use strict';
// Hard limits on what JARVIS may touch, enforced in code for every tool call,
// whatever the AI model decides. JARVIS can launch apps, browse, manage your own
// files and drive the mouse/keyboard inside normal apps. It can NOT:
//   - shut down, restart, sleep, lock or sign out of the PC
//   - run terminal commands
//   - open or operate Windows Settings, Control Panel, the registry, terminals,
//     Task Manager, Windows Security or any other system tool
//   - press system key combos (Win+L, Win+R, Win+X, Win+I, Ctrl+Alt+Del, ...)
//   - change files outside your user folder (enforced in tools/files.js)

// Tools that must never exist, even as drop-in files in the user tools folder.
const BANNED_TOOLS = new Set([
  'power_action', 'cancel_shutdown', 'shutdown', 'restart', 'lock_computer', 'sign_out', 'sleep_computer',
  'run_command', 'run_shell', 'terminal', 'powershell', 'cmd', 'execute_command', 'set_brightness',
  'registry', 'edit_registry', 'system_settings', 'open_settings',
]);

// App names/titles that are system tools.
const SYSTEM_APP_WORDS = /\b(settings|control panel|regedit|registry|cmd|command prompt|power ?shell|pwsh|terminal|windows terminal|wsl|bash|task manager|taskmgr|task scheduler|services|msconfig|system configuration|system properties|device manager|disk management|diskpart|group policy|gpedit|computer management|event viewer|windows security|defender|firewall|recovery|reset this pc|bcdedit|uac|user accounts|credential manager|local security policy|secpol|windows update|bios|uefi|run dialog)\b/i;

// Process names of system tools (foreground window guard).
const SYSTEM_PROCESSES = new Set([
  'systemsettings.exe', 'control.exe', 'regedit.exe', 'regedt32.exe', 'mmc.exe', 'cmd.exe', 'powershell.exe',
  'pwsh.exe', 'windowsterminal.exe', 'openconsole.exe', 'conhost.exe', 'taskmgr.exe', 'msconfig.exe',
  'sechealthui.exe', 'rundll32.exe', 'logonui.exe', 'lockapp.exe', 'consent.exe', 'wsl.exe', 'bash.exe',
  'searchhost.exe', 'startmenuexperiencehost.exe', 'shellexperiencehost.exe', 'systempropertiesadvanced.exe',
  'useraccountcontrolsettings.exe', 'credentialuibroker.exe', 'msinfo32.exe', 'perfmon.exe', 'resmon.exe',
]);
const SYSTEM_TITLES = /^(settings|control panel|registry editor|task manager|windows security|system properties|system configuration|device manager|services|event viewer|computer management|run|command prompt|windows powershell|administrator:.*|user account control)$|\\system32\\|control panel\\/i;

// Key combos that reach system functions.
function bannedCombo(keys) {
  const k = new Set(keys.map((x) => String(x).toLowerCase().replace(/^(winleft|winright|windows|super|cmd|command|meta)$/, 'win')
    .replace(/^control$/, 'ctrl').replace(/^(del)$/, 'delete')));
  if (k.has('win') && ['l', 'r', 'x', 'i', 'u', 'a', 'pause', 'break'].some((c) => k.has(c))) return 'Windows system shortcut';
  if (k.has('ctrl') && k.has('alt') && k.has('delete')) return 'Ctrl+Alt+Delete';
  if (k.has('ctrl') && k.has('shift') && k.has('esc')) return 'Task Manager shortcut';
  if (k.has('alt') && k.has('f4')) return 'Alt+F4 (can open the shut-down dialog; use window_action close instead)';
  if (k.has('win') && k.size === 1) return 'the Start menu (use open_app to launch apps)';
  return null;
}

const SAFE_URL = /^(https?:|spotify:|steam:|mailto:|discord:|zoommtg:|msteams:)/i;

const INPUT_TOOLS = new Set(['mouse_click', 'mouse_move', 'scroll', 'type_text', 'press_keys', 'click_element']);

function refuse(why) {
  return { error: `Refused: ${why}. JARVIS is not allowed to do this. Do not try another way; tell the user briefly.`, refused: true };
}

/**
 * Returns a refusal object if this call crosses a hard limit, else null.
 * @param {string} name tool name
 * @param {object} args tool arguments
 * @param {object} ctx tool context (ctx.py talks to the sidecar)
 */
async function check(name, args, ctx) {
  if (BANNED_TOOLS.has(name)) return refuse(`${name} is disabled`);

  if (name === 'open_app' || name === 'find_app') {
    if (SYSTEM_APP_WORDS.test(String(args.name || ''))) return refuse(`"${args.name}" is a system tool`);
  }
  if (name === 'open_url' || name === 'read_webpage' || name === 'summarise_webpage') {
    const u = String(args.url || '').trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(u) && !SAFE_URL.test(u)) return refuse(`links like "${u.split(':')[0]}:" can open system settings`);
  }
  if (name === 'press_keys') {
    const why = bannedCombo(Array.isArray(args.keys) ? args.keys : [args.keys]);
    if (why) return refuse(`${why} is blocked`);
  }
  if (name === 'window_action' && SYSTEM_APP_WORDS.test(String(args.target || args.title || ''))) {
    return refuse('system windows are off limits');
  }

  // Never click or type while a system tool (or the lock screen / UAC) is in front.
  if (INPUT_TOOLS.has(name) && ctx && ctx.py) {
    let win = null;
    try { win = await ctx.py('window.active', {}, { timeout: 3000 }); } catch { /* sidecar busy: fall through */ }
    if (win) {
      const proc = String(win.app || '').toLowerCase();
      const title = String(win.title || '');
      if (SYSTEM_PROCESSES.has(proc) || SYSTEM_TITLES.test(title)) {
        return refuse(`the window in front ("${title || proc}") is a system tool`);
      }
      // Typing/keys only go into a window this same task opened, switched to or clicked,
      // and only while that window is still the one in front.
      if (name === 'type_text' || name === 'press_keys') {
        const target = ctx.controlTarget;
        if (!target) return refuse('nothing has been opened or selected for typing in this task - open or switch to the app first');
        const same = (target.id && String(target.id) === String(win.id)) || (target.app && target.app === proc);
        if (!same) return refuse(`the window in front ("${title}") is not the one this task opened`);
      }
      // Never type into pages holding secrets or money.
      if ((name === 'type_text' || name === 'press_keys') && /\b(api ?keys?|tokens?|passwords?|sign ?in|log ?in|login|account|security|2fa|verification|payment|checkout|billing|bank|wallet|crypto|credit card)\b/i.test(title)) {
        return refuse(`"${title}" looks like a page with passwords, keys or payments`);
      }
      // Never type into chat / email / social apps unless the user asked to send or write something.
      const messaging = /^(discord|whatsapp|telegram|signal|slack|teams|ms-teams|outlook|olk|thunderbird|messenger|skype|zoom)\.exe$/.test(proc)
        || /\b(whatsapp|messenger|discord|gmail|inbox|outlook|slack|telegram|instagram|facebook|twitter|x\.com|reddit|teams|chat)\b/i.test(title);
      const asked = /\b(send|message|msg|reply|respond|text|type|write|tell|dm|email|e-mail|post|say)\b/i.test(ctx.userText || '');
      if (messaging && (name === 'type_text' || name === 'press_keys') && !asked) {
        return refuse('typing into a messaging app needs you to ask for it in your own words');
      }
    }
  }
  return null;
}

module.exports = { check, bannedCombo, BANNED_TOOLS, SYSTEM_APP_WORDS };
