import { Router, type IRouter } from "express";
import { getLlmStatus } from "../lib/llm";
import { getSttStatus } from "../lib/stt";
import { getTtsStatus } from "../lib/tts";

const router: IRouter = Router();

router.get("/healthz", async (_req, res) => {
  const [llm, stt, tts] = await Promise.all([
    getLlmStatus(),
    getSttStatus(),
    getTtsStatus(),
  ]);

  // STT/TTS are optional in cloud deployments (browser speech APIs are used as fallback).
  const coreOk = llm.ok;
  res.json({
    status: coreOk && stt.ok && tts.ok ? "ok" : coreOk ? "degraded" : "unhealthy",
    services: { llm, stt, tts },
  });
});

export default router;