FROM nvidia/cuda:12.4.1-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1
ENV PYTHONPATH=/app/apps/audio-engine
ENV TORCH_HOME=/data/cache/torch
ENV HF_HOME=/data/cache/huggingface

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip ffmpeg libsndfile1 ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY apps/audio-engine/requirements.txt ./requirements.txt
RUN pip3 install --no-cache-dir --upgrade pip \
 && pip3 install --no-cache-dir "torch>=2.4.0,<2.6.0" "torchaudio>=2.4.0,<2.6.0" --index-url https://download.pytorch.org/whl/cu124 \
 && pip3 install --no-cache-dir -r requirements.txt --extra-index-url https://download.pytorch.org/whl/cu124

COPY apps/audio-engine ./apps/audio-engine
ENV AUDIO_ENGINE_PORT=8000
ENV REQUIRE_CUDA=true

EXPOSE 8000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python3", "apps/audio-engine/server.py"]
