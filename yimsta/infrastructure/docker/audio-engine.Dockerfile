FROM nvidia/cuda:12.4.1-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip ffmpeg libsndfile1 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY apps/audio-engine/requirements.txt ./requirements.txt
RUN pip3 install --no-cache-dir -r requirements.txt \
 && pip3 install --no-cache-dir demucs torch torchaudio --index-url https://download.pytorch.org/whl/cu124

COPY apps/audio-engine ./apps/audio-engine
ENV AUDIO_ENGINE_PORT=8000
ENV REQUIRE_CUDA=true

EXPOSE 8000
CMD ["python3", "apps/audio-engine/audio_engine/server.py"]
