// Keep identifiers in data/API values, and names in the reading interface.
// This default leaf is replaceable with an ordinary ui.assets contribution.
export function formatSessionChat(session = {}) {
  const name=typeof session.chatName==='string'?session.chatName.trim():'';
  if(name)return name;
  const key=String(session.chatKey??'');
  if(key.startsWith('tg:private:'))return '[TG] 私聊';
  if(key.startsWith('tg:group:'))return '[TG] 群聊';
  return key.startsWith('private:')?'私聊':'群聊';
}
