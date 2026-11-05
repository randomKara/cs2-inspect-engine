# Steam client + CS2 runtime for capturing reference shots (see golden/README.md).
# The X server (with the NVIDIA GPU) runs on the host; this image only needs the client side.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN dpkg --add-architecture i386 && apt-get update && apt-get install -y --no-install-recommends \
      steam-installer ca-certificates curl xz-utils file zenity dbus-x11 \
      libgl1:i386 libglx-mesa0:i386 libgl1-mesa-dri:i386 libgl1 libglx-mesa0 libgl1-mesa-dri \
      libvulkan1 libvulkan1:i386 vulkan-tools mesa-utils \
      xdotool x11-utils x11-xserver-utils imagemagick python3 fonts-liberation \
      libnss3 libxss1 libasound2t64 libpulse0 libgtk2.0-0t64 libgdk-pixbuf2.0-0 \
 && rm -rf /var/lib/apt/lists/*
# steam-installer puts the bootstrap launcher in /usr/games
ENV PATH=/usr/games:$PATH
