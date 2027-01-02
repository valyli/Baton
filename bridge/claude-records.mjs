// Claude Code transcript records that need reading the same way by sync and search.
export function normalizeClaudeQueuedInput(message) {
  // Render system local_command output like the older <local-command-stdout> user row.
  if (message?.type === 'system' && message.subtype === 'local_command'
    && /^<local-command-stdout>/.test(message.content || '')) {
    return { ...message, type: 'user', message: { role: 'user', content: message.content } };
  }
  const attachment = message?.attachment;
  if (message?.type !== 'attachment' || attachment?.type !== 'queued_command'
    || !attachment.source_uuid) return message;
  return {
    ...message,
    type: 'user',
    uuid: attachment.source_uuid,
    message: { role: 'user', content: attachment.prompt ?? '' },
  };
}

export function isClaudeLocalCommandCaveat(msg) {
  const content = msg?.message?.content;
  return msg?.type === 'user'
    && msg.isMeta === true
    && typeof content === 'string'
    && content.trimStart().startsWith('<local-command-caveat>');
}
