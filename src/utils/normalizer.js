/**
 * Normalizzatore formati API Anthropic ↔ OpenAI
 * Converte tra i due formati di richiesta/risposta
 */

/**
 * Converte richiesta Anthropic (/v1/messages) in formato OpenAI (/v1/chat/completions)
 */
function anthropicToOpenAI(req) {
  const obj = req?.body ?? req;
  const {
    model = 'claude-sonnet-4-20250514',
    max_tokens = 1024,
    messages,
    system,
    temperature,
    top_p,
    stop_sequences,
    stream = false,
    ...metadata
  } = obj || {};

  const openaiMessages = [];

  // Anthropic usa {role, content} dove content può essere string o array di blocks
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      openaiMessages.push({ role: msg.role, content: msg.content });
    } else if (Array.isArray(msg.content)) {
      // Unisci text blocks in un unico contenuto
      const textParts = msg.content
        .filter(c => c.type === 'text')
        .map(c => c.text)
        .join('\n\n');
      openaiMessages.push({ role: msg.role, content: textParts || '' });
    }
  }

  // System message Anthropic → user message OpenAI
  if (system) {
    const systemText = typeof system === 'string' ? system :
      (Array.isArray(system) ? system.map(s => s.text || '').join('\n\n') : '');
    if (systemText) {
      openaiMessages.unshift({ role: 'system', content: systemText });
    }
  }

  return {
    model,
    messages: openaiMessages,
    max_tokens: max_tokens,
    temperature: temperature ?? 1.0,
    top_p: top_p,
    stop: stop_sequences,
    stream,
    ...metadata
  };
}

/**
 * Converte richiesta OpenAI (/v1/chat/completions) in formato Anthropic (/v1/messages)
 */
function openAItoAnthropic(req) {
  const obj = req?.body ?? req;
  const {
    model = 'claude-sonnet-4-20250514',
    messages,
    max_tokens,
    temperature,
    top_p,
    stop,
    stream = false,
    ...metadata
  } = obj || {};

  const anthropicMessages = [];
  let system = null;

  for (const msg of messages) {
    if (msg.role === 'system') {
      system = msg.content;
      continue;
    }
    anthropicMessages.push({ role: msg.role, content: msg.content });
  }

  return {
    model,
    max_tokens: max_tokens ?? 1024,
    messages: anthropicMessages,
    system,
    temperature: temperature ?? 1.0,
    top_p,
    stop_sequences: stop,
    stream,
    ...metadata
  };
}

/**
 * Converte risposta Anthropic in formato OpenAI
 */
function anthropicResponseToOpenAI(anthropicRes) {
  const contentBlocks = anthropicRes.content || [];
  const textContent = contentBlocks
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n\n');

  return {
    id: anthropicRes.id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: anthropicRes.model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: textContent
      },
      finish_reason: anthropicRes.stop_reason
    }],
    usage: {
      prompt_tokens: anthropicRes.usage?.input_tokens || 0,
      completion_tokens: anthropicRes.usage?.output_tokens || 0,
      total_tokens: (anthropicRes.usage?.input_tokens || 0) +
                     (anthropicRes.usage?.output_tokens || 0)
    }
  };
}

/**
 * Converte risposta OpenAI in formato Anthropic
 */
function openAIResponseToAnthropic(openaiRes) {
  const choice = openaiRes.choices?.[0] || {};
  const content = choice.message?.content || '';

  return {
    id: openaiRes.id,
    object: 'chat.completion',
    created: openaiRes.created,
    model: openaiRes.model,
    content: [{ type: 'text', text: content }],
    stop_reason: choice.finish_reason,
    usage: {
      input_tokens: openaiRes.usage?.prompt_tokens || 0,
      output_tokens: openaiRes.usage?.completion_tokens || 0
    }
  };
}

/**
 * Converte stream Anthropic in formato OpenAI streaming
 */
function anthropicStreamToOpenAI(anthropicChunk) {
  // Anthropic stream: {type: 'content_block_delta', delta: {text: '...'}}
  if (anthropicChunk.type === 'content_block_delta' && anthropicChunk.delta?.text) {
    return {
      id: anthropicChunk.id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: anthropicChunk.model,
      choices: [{
        index: 0,
        delta: { role: 'assistant', content: anthropicChunk.delta.text },
        finish_reason: null
      }]
    };
  }

  if (anthropicChunk.type === 'message_stop') {
    return {
      id: anthropicChunk.id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: anthropicChunk.model,
      choices: [{
        index: 0,
        delta: {},
        finish_reason: anthropicChunk.stop_reason
      }]
    };
  }

  return null;
}

module.exports = {
  anthropicToOpenAI,
  openAItoAnthropic,
  anthropicResponseToOpenAI,
  openAIResponseToAnthropic,
  anthropicStreamToOpenAI
};
