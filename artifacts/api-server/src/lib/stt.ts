const STT_BASE_URL = (process.env.STT_BASE_URL ?? "http://stt:8080").trim();

export interface TranscribeResult {
  text: string;
  language?: string;
  duration?: number;
}

function sttEnabled(): boolean {
  return Boolean(STT_BASE_URL);
}

export async function transcribeAudio(audioBuffer: Buffer, filename = "audio.webm", language?: string): Promise<TranscribeResult> {
  if (!sttEnabled()) {
    throw new Error("Speech-to-text is not configured on this server.");
  }
  const formData = new FormData();
  formData.append("file", new Blob([new Uint8Array(audioBuffer)], { type: "audio/webm" }), filename);
  if (language) formData.append("language", language);

  const response = await fetch(`${STT_BASE_URL}/transcribe`, {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`STT service error: ${response.status} ${text}`);
  }

  return response.json() as Promise<TranscribeResult>;
}

export async function getSttStatus(): Promise<{ ok: boolean; optional?: boolean; baseUrl: string; error?: string }> {
  if (!sttEnabled()) {
    return { ok: true, optional: true, baseUrl: "", error: "Not configured (browser speech recognition can be used)" };
  }
  try {
    const response = await fetch(`${STT_BASE_URL}/health`);
    if (!response.ok) return { ok: false, baseUrl: STT_BASE_URL, error: `HTTP ${response.status}` };
    return { ok: true, baseUrl: STT_BASE_URL };
  } catch (err: any) {
    return { ok: false, baseUrl: STT_BASE_URL, error: err.message };
  }
}