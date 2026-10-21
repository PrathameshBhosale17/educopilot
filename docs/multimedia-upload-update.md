# Multimedia Upload — Team Update

## What changed

The document ingestion UI now accepts PDF, image, and video files alongside
the existing `.docx` / `.txt` / `.md` / `.zip` types. The picker surfaces the
new options; backend chunk extraction for these formats is the next step.

## Where to find it

- **Branch:** `feature/multimedia-upload-ingestion`
- **Repo:** https://github.com/Bhojraj-D/Accion-Labs-4B
- **PR:** https://github.com/Bhojraj-D/Accion-Labs-4B/pull/new/feature/multimedia-upload-ingestion (not yet opened — open when ready for review)

## Env setup required

Multimedia processing needs cloud API keys, set locally in your own `.env`
(gitignored, never committed):

| Variable | Purpose |
|---|---|
| `GROQ_API_KEY` | Groq API — vision/whisper models for image & audio/video processing |
| `VISION_API_KEY` | Gemini API — image captioning/OCR (Groq has no vision model) |

See `.env.example` for the full variable list and defaults.

## Next steps

- Implement backend chunk extraction for PDF / image / video uploads.
- Open the PR above once ready for review.
