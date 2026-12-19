'use strict';
// Decides whether something the user said is a COMMAND (may use tools / control the
// PC) or just CONVERSATION (answered with words only - no tools, so chatting can
// never move the mouse, open apps or type anything).
const ACTION = new RegExp([
  '\\b(open|launch|start|run|close|quit|exit|kill|play|pause|resume|skip|next|previous|rewind|stop the|volume|louder|quieter|mute|unmute)\\b',
  '\\b(set|start|cancel) (a |an |the )?(timer|alarm|reminder)\\b', '\\btimer\\b', '\\bremind me\\b', '\\breminders?\\b',
  '\\b(take|make|add|write|show|list|delete) (a |my )?notes?\\b',
  '\\b(search|google|look up|look for|find|locate|where is|where are)\\b',
  '\\b(move|rename|delete|remove|organi[sz]e|tidy|sort|create|make) (a |the |my |this |that )?(file|folder|files|folders|download|desktop|document)',
  '\\b(click|double.?click|right.?click|type|press|scroll|drag|select|highlight|copy|paste|clipboard)\\b',
  '\\b(switch to|go to|show me|bring up|focus|minimi[sz]e|maximi[sz]e)\\b',
  '\\b(screen|screenshot|window|windows|tab|tabs|desktop)\\b',
  '\\b(read|summari[sz]e|open) (this|the|that) (page|website|site|article|link)\\b', '\\bhttps?:|\\bwww\\.|\\.(com|co\\.uk|org|net|io)\\b',
  '\\b(send|message|email|reply|text|dm)\\b', '\\b(call|ring|phone|whatsapp) me\\b', '\\bwhatsapp\\b',
  '\\b(spotify|steam|discord|chrome|roblox|notepad|youtube|game|song|music|playlist|album)\\b',
  '\\b(remember|forget|recall|what do you know about me)\\b',
  '\\b(battery|cpu|gpu|ram|vram|memory usage|temperature|temp|stats|disk space)\\b',
  '\\b(weather|forecast|news|headlines|price of|stock|score of|latest)\\b',
  '\\b(download|install|update|upload)\\b',
  '\\b(calendar|schedule|appointment|event|meeting|agenda|diary)\\b', '\\b(tomorrow|tonight|on (monday|tuesday|wednesday|thursday|friday|saturday|sunday)) at\\b', '\\bat \\d{1,2}(:\\d\\d)? ?(am|pm)?\\b',
  '\\b(folder|folders|file|files|installed|my apps|my games|my pc|my computer)\\b',
].join('|'), 'i');

function isCommand(text) {
  return ACTION.test(String(text || ''));
}

module.exports = { isCommand };
