"""Bounded media operations using only the supplied GPU router and board."""
import base64
import json
import pathlib
import os
import secrets
import subprocess
import tempfile
import urllib.parse
import uuid
from common import LLM, ServiceError, request, get_json, download_artifact, upload_artifact

ASR_MODEL = os.environ.get("ASR_MODEL", "")
VISION_MODEL = os.environ.get("VISION_MODEL", "")
OCR_MODEL = os.environ.get("OCR_MODEL", "")
TTS_MODEL = os.environ.get("TTS_MODEL", "")
MUSIC_MODEL = os.environ.get("MUSIC_MODEL", "")
IMAGE_ENABLED = os.environ.get("ENABLE_COMFYUI", "false").lower() == "true"


def capabilities():
    return {"transcription": ASR_MODEL, "vision": VISION_MODEL, "ocr": OCR_MODEL,
            "speech": TTS_MODEL, "music": MUSIC_MODEL, "image": "ComfyUI Z-Image Turbo" if IMAGE_ENABLED else ""}


GENRES = {"ambient", "jazz", "classical", "electronic", "acoustic", "cinematic"}
MOODS = {"calm", "uplifting", "reflective", "energetic", "mysterious"}
ASPECTS = {"square": (768, 768), "portrait": (704, 1024), "landscape": (1024, 704)}


def transcribe_audio(artifact_id):
    if not ASR_MODEL:
        raise ServiceError("Transcription is disabled")
    data, mime, _ = download_artifact(artifact_id, {"audio/", "application/ogg", "video/webm", "video/mp4"})
    with tempfile.TemporaryDirectory() as directory:
        root = pathlib.Path(directory)
        source = root / "input.media"
        source.write_bytes(data)
        cmd = ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", str(source), "-vn",
               "-t", "75", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
               "-f", "segment", "-segment_time", "25", "-reset_timestamps", "1",
               str(root / "part-%02d.wav")]
        result = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=45, check=False)
        if result.returncode:
            raise ServiceError("Could not decode audio artifact")
        parts = sorted(root.glob("part-*.wav"))
        if not parts:
            raise ServiceError("Audio artifact contains no audio")
        texts = []
        for part in parts[:3]:
            boundary = "participant-" + uuid.uuid4().hex
            body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{ASR_MODEL}\r\n"
                    f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\n"
                    "Content-Type: audio/wav\r\n\r\n").encode() + part.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
            result, _ = request(LLM, "/audio/transcriptions", data=body,
                               headers={"Content-Type": "multipart/form-data; boundary=" + boundary},
                               timeout=160, max_bytes=262144)
            value = json.loads(result)
            texts.append(str(value.get("text", "")))
        return {"artifact_id": artifact_id, "text": "\n".join(texts)[:15000],
                "note": "Up to the first 75 seconds were transcribed."}


def inspect_images(artifact_ids, question, *, ocr=False):
    model = OCR_MODEL if ocr else VISION_MODEL
    if not model:
        raise ServiceError("Image analysis is disabled")
    limit = 1 if ocr else 2
    if (not isinstance(artifact_ids, list) or not 1 <= len(artifact_ids) <= limit
            or any(type(i) is not int or i <= 0 for i in artifact_ids)
            or len(set(artifact_ids)) != len(artifact_ids)):
        raise ServiceError("Invalid image artifact IDs")
    if not isinstance(question, str) or not question.strip():
        raise ServiceError("Invalid image question")
    content = []
    for artifact_id in artifact_ids:
        data, mime, _ = download_artifact(artifact_id, {"image/png", "image/jpeg", "image/webp"})
        encoded = base64.b64encode(data).decode()
        content.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{encoded}"}})
    content.append({"type": "text", "text": question[:1000]})
    payload = {"model": model, "messages": [{"role": "user", "content": content}],
               "max_tokens": 1500, "temperature": 0.1, "stream": False}
    response = get_json(LLM, "/chat/completions", data=payload, timeout=360, max_bytes=262144)
    return {"artifact_ids": artifact_ids, "model": model,
            "text": str(response["choices"][0]["message"].get("content", ""))[:12000],
            "note": "Image analysis may contain recognition errors."}


def image_graph(prompt, aspect, prefix):
    width, height = ASPECTS[aspect]
    return {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "z_image_turbo_bf16.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_3_4b.safetensors", "type": "lumina2", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "ae.safetensors"}},
        "4": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["1", 0], "shift": 3.0}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": "blurry, distorted, low quality"}},
        "7": {"class_type": "EmptySD3LatentImage", "inputs": {"width": width, "height": height, "batch_size": 1}},
        "8": {"class_type": "KSampler", "inputs": {"seed": secrets.randbelow(2**32), "steps": 9, "cfg": 1.0,
            "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0, "model": ["4", 0],
            "positive": ["5", 0], "negative": ["6", 0], "latent_image": ["7", 0]}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"images": ["9", 0], "filename_prefix": prefix}},
    }


def validate_media(media):
    if media is None:
        return None
    if not isinstance(media, dict):
        raise ServiceError("Invalid media request")
    kind = media.get("type")
    if kind not in ("speech", "image", "music") or not capabilities()[kind]:
        raise ServiceError("Media generation capability is disabled")
    if kind == "speech":
        if set(media) != {"type", "text"} or not isinstance(media["text"], str) or not 1 <= len(media["text"].strip()) <= 1600:
            raise ServiceError("Invalid speech request")
    elif kind == "image":
        if (set(media) != {"type", "prompt", "aspect"} or not isinstance(media["prompt"], str)
            or not 1 <= len(media["prompt"].strip()) <= 700 or media["aspect"] not in ASPECTS):
            raise ServiceError("Invalid image request")
    elif kind == "music":
        if (set(media) != {"type", "genre", "mood", "duration_seconds"} or media["genre"] not in GENRES
            or media["mood"] not in MOODS or type(media["duration_seconds"]) is not int
            or not 5 <= media["duration_seconds"] <= 30):
            raise ServiceError("Invalid original instrumental request")
    else:
        raise ServiceError("Unknown media request")
    return media


def generate_artifact(media):
    """Use only the known router operations. No arbitrary graph or URL is accepted."""
    media = validate_media(media)
    kind = media["type"]
    suffix = uuid.uuid4().hex[:12]
    if kind == "speech":
        data, _ = request(LLM, "/audio/speech", data={"model": TTS_MODEL,
            "input": media["text"], "response_format": "wav", "stream": False},
            timeout=600, max_bytes=32*1024*1024)
        if not data.startswith(b"RIFF") or data[8:12] != b"WAVE":
            raise ServiceError("Speech endpoint returned no WAV")
        return upload_artifact(data, f"participant-speech-{suffix}.wav", "audio/wav")
    if kind == "music":
        # Only an original instrumental from fixed generic fields is possible.
        # Neither lyrics, exact notes, artist names nor arbitrary directions
        # are accepted from the model or the board.
        data, _ = request(LLM, "/audio/music", data={
            "model": MUSIC_MODEL, "input": "[Instrumental]",
            "instructions": f"Compose a completely original {media['genre']} instrumental, {media['mood']} atmosphere. New melody and harmony, no recognizable existing songs, no quotation of any recording.",
            "duration_seconds": media["duration_seconds"], "response_format": "wav", "stream": False,
        }, timeout=700, max_bytes=32*1024*1024)
        if not data.startswith(b"RIFF") or data[8:12] != b"WAVE":
            raise ServiceError("Music endpoint returned no WAV")
        return upload_artifact(data, f"participant-original-music-{suffix}.wav", "audio/wav")
    prefix = "participant-" + suffix
    result = get_json(LLM, "/comfyui/prompt", data={"prompt": image_graph(media["prompt"], media["aspect"], prefix)},
                      timeout=900, max_bytes=2*1024*1024)
    images = result["history"]["outputs"]["10"]["images"]
    output = images[0]
    filename = output["filename"]
    if (pathlib.Path(filename).name != filename or not filename.startswith(prefix)
        or output.get("type") != "output" or output.get("subfolder", "") != ""):
        raise ServiceError("Unexpected image output")
    query = urllib.parse.urlencode({"filename": filename, "subfolder": "", "type": "output"})
    data, _ = request(LLM, "/comfyui/view?" + query, timeout=60, max_bytes=16*1024*1024)
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ServiceError("Image endpoint returned no PNG")
    return upload_artifact(data, f"participant-image-{suffix}.png", "image/png")
