import { redact } from "./config.mjs";
import { PauseSignal } from "./control.mjs";

function extractJson(text) {
  const input = String(text || "").trim();
  try {
    return JSON.parse(input);
  } catch {}

  const fenced = input.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }

  const first = input.indexOf("{");
  const last = input.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(input.slice(first, last + 1));
    } catch {}
  }
  throw new Error("LLM 返回内容不是可解析的 JSON");
}

function classifyError(status, detail) {
  if (status === 404 && /ModelNotOpen|model[^a-z]?not/i.test(detail)) {
    return "模型未开通（404 ModelNotOpen）：请确认该模型在当前账号已开通，或在模型设置中更换模型名。";
  }
  if (status === 401 || status === 403) {
    return "鉴权失败（401/403）：API Key 无效或没有访问权限。";
  }
  if (status === 429) {
    return "请求被限流（429）：稍后重试，或降低任务频率。";
  }
  if (status >= 500) return `服务端错误（${status}）。`;
  return "";
}

export async function callJsonLLM({
  provider,
  system,
  user,
  temperature = 0.5,
  maxTokens = 16000,
  stream = true,
  log,
  signal = null,
}) {
  if (!provider?.baseUrl) throw new Error("模型设置缺少 Base URL，请先在模型设置中填写并保存。");
  if (!provider.model) throw new Error("模型设置缺少模型名，请先在模型设置中填写并保存。");
  if (provider.needsKey && !provider.apiKey) throw new Error("当前 Provider 缺少 API Key，请先在模型设置中填写。");

  const endpoint = `${provider.baseUrl}/chat/completions`;
  log?.("info", `调用 ${provider.label} / ${provider.model}`);
  const controller = new AbortController();
  const headerTimeout = setTimeout(
    () => controller.abort(new Error("HEADER_TIMEOUT")),
    360_000,
  );
  let idleTimeout = null;
  let bodyTimeout = null;
  let streamStarted = false;
  const started = Date.now();

  try {
    const headers = { "Content-Type": "application/json" };
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        stream,
      }),
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    });

    if (!response.ok) {
      const raw = await response.text();
      const safeRaw = redact(raw, provider.apiKey);
      const classified = classifyError(response.status, safeRaw);
      throw new Error(
        `${provider.label} HTTP ${response.status}：${classified || safeRaw.slice(0, 1200)}`,
      );
    }
    clearTimeout(headerTimeout);

    const contentType = response.headers.get("content-type") || "";
    let content = "";
    let usage = null;
    if (stream && contentType.includes("text/event-stream")) {
      streamStarted = true;
      log?.("info", "模型已开始流式返回");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let done = false;
      let lastProgressLog = Date.now();
      let nextProgressChars = 2000;
      while (!done) {
        clearTimeout(idleTimeout);
        idleTimeout = setTimeout(
          () => controller.abort(new Error("STREAM_IDLE_TIMEOUT")),
          120_000,
        );
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || "";
        for (const event of events) {
          for (const line of event.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") {
              if (data === "[DONE]") done = true;
              continue;
            }
            try {
              const payload = JSON.parse(data);
              const delta = payload?.choices?.[0]?.delta?.content;
              if (delta) content += delta;
              const message = payload?.choices?.[0]?.message?.content;
              if (message && !content) content = message;
              if (payload?.usage) usage = payload.usage;
            } catch {}
          }
        }
        if (content.length >= nextProgressChars || Date.now() - lastProgressLog >= 15_000) {
          log?.("info", `模型流式返回中：${content.length} 字`);
          nextProgressChars = content.length + 2000;
          lastProgressLog = Date.now();
        }
      }
    } else {
      bodyTimeout = setTimeout(
        () => controller.abort(new Error("BODY_TIMEOUT")),
        360_000,
      );
      const raw = await response.text();
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw new Error("模型接口返回了无法解析的响应");
      }
      content = payload?.choices?.[0]?.message?.content || payload?.choices?.[0]?.delta?.content || "";
      usage = payload?.usage || null;
    }
    if (!content) throw new Error("模型接口响应中没有可解析的 message.content");
    const json = extractJson(content);
    log?.(
      "success",
      `模型调用完成，用时 ${Math.round((Date.now() - started) / 1000)} 秒，tokens=${usage?.total_tokens ?? "未知"}`,
    );
    return { json, usage, model: provider.model, content };
  } catch (error) {
    if (signal?.aborted) throw new PauseSignal();
    if (error.name === "AbortError") {
      const reason = controller.signal.reason?.message || error.message || "";
      if (reason === "STREAM_IDLE_TIMEOUT") {
        throw new Error("模型流式响应连续 120 秒没有新数据，已中止");
      }
      if (streamStarted) {
        throw new Error("模型流式连接被网络层中断");
      }
      throw new Error("模型接口连接超时，未收到响应");
    }
    if (error.cause?.code === "EACCES" || error.cause?.code === "ENOTFOUND") {
      throw new Error(`网络连接失败（${error.cause.code}）：无法访问 ${provider.baseUrl}，请检查网络或本地模型服务是否已启动。`);
    }
    if (error.cause?.code) {
      throw new Error(`网络错误 ${error.cause.code}：${error.cause.message || error.message}`);
    }
    throw new Error(redact(error.message, provider.apiKey));
  } finally {
    clearTimeout(headerTimeout);
    clearTimeout(idleTimeout);
    clearTimeout(bodyTimeout);
  }
}

export async function testProvider(provider) {
  const started = Date.now();
  const result = await callJsonLLM({
    provider,
    system: "You are a connectivity test assistant. Return a JSON object.",
    user: 'Return this JSON object exactly: {"reply":"OK"}',
    temperature: 0,
    maxTokens: 16,
    log: () => {},
  });
  return { ok: true, latencyMs: Date.now() - started, reply: result.content };
}

// Kept for backward compatibility with any older importers.
export async function callKimiJson(opts) {
  return callJsonLLM(opts);
}
