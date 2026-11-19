"""Speech-to-text worker for remote-omp: Whisper (MLX) kept loaded between requests.

Run by src/daemon/stt.ts as `uv run --with mlx-whisper python stt_worker.py <model dir>`.
Protocol, one JSON object per line:
  out  {"ready": true}                                       once the model is loaded
  in   {"id": 1, "path": "/tmp/x.m4a", "languages": ["en", "fa"]}
  out  {"id": 1, "text": "...", "language": "en"}  or  {"id": 1, "error": "..."}
Library chatter goes to stderr; stdout carries only the protocol.
"""

import json
import sys

reply = sys.stdout
sys.stdout = sys.stderr

import mlx.core as mx  # noqa: E402
import mlx_whisper  # noqa: E402
from mlx_whisper.audio import N_FRAMES, N_SAMPLES, load_audio, log_mel_spectrogram, pad_or_trim  # noqa: E402
from mlx_whisper.transcribe import ModelHolder  # noqa: E402

MODEL = sys.argv[1]


def send(message):
    reply.write(json.dumps(message, ensure_ascii=False) + "\n")
    reply.flush()


def language_of(audio, allowed):
    """Whisper's language guess, limited to the languages you speak: a short English sentence with an accent
    must not come back as, say, Urdu."""
    model = ModelHolder.get_model(MODEL, mx.float16)
    if not allowed or not model.is_multilingual:
        return None
    mel = log_mel_spectrogram(audio, n_mels=model.dims.n_mels, padding=N_SAMPLES)
    _, probs = model.detect_language(pad_or_trim(mel, N_FRAMES, axis=-2).astype(mx.float16))
    return max(allowed, key=lambda code: probs.get(code, 0.0))


def transcribe(path, allowed):
    audio = load_audio(path)
    language = language_of(audio, allowed)
    result = mlx_whisper.transcribe(
        audio,
        path_or_hf_repo=MODEL,
        language=language,
        # Each dictation is short and independent; carrying text over only invites repeated hallucinations.
        condition_on_previous_text=False,
        verbose=None,
    )
    return result["text"].strip(), result.get("language", language)


def main():
    ModelHolder.get_model(MODEL, mx.float16)
    send({"ready": True})
    for line in sys.stdin:
        if not line.strip():
            continue
        request = json.loads(line)
        try:
            text, language = transcribe(request["path"], request.get("languages") or [])
            send({"id": request["id"], "text": text, "language": language})
        except Exception as error:  # noqa: BLE001 - every failure goes back to the phone as a message
            send({"id": request["id"], "error": str(error) or type(error).__name__})


main()
