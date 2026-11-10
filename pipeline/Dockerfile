# Image used to run the asset pipeline. Source2Viewer-CLI (ValveResourceFormat) is mounted at /vrf,
# the game install at /game, so neither is baked into the image.
FROM python:3.12-slim
RUN pip install --no-cache-dir pillow==11.0.0 numpy==2.1.3 OpenEXR==3.3.2 pillow-avif-plugin==1.6.0
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
WORKDIR /pipeline
ENTRYPOINT ["python3", "-m", "skin_pipeline"]
