{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  zstd,
  alsa-lib,
  fontconfig,
  libGL,
  libx11,
  libxcursor,
  libxi,
  libxkbcommon,
  libxrandr,
  vulkan-loader,
  wayland,
  opencode,
  dashboard,
  dashboardClient ? "${dashboard.client}/bin/exr",
}:
stdenv.mkDerivation (finalAttrs: {
  pname = "opencode-rune";
  version = "0.0.0-dev-610";

  src = fetchurl {
    url = "https://github.com/anomalyco/opencode-rune/releases/download/v${finalAttrs.version}/OpenCode-Rune-${finalAttrs.version}-linux-x64.tar.zst";
    hash = "sha256-r204d485cfPdOX+3a4HZbIblSCKn6rTBjhKuxmmdD2Q=";
  };

  sourceRoot = ".";
  nativeBuildInputs = [autoPatchelfHook makeWrapper zstd];
  runtimeDependencies = map lib.getLib [
    alsa-lib
    fontconfig
    libGL
    libx11
    libxcursor
    libxi
    libxkbcommon
    libxrandr
    vulkan-loader
    wayland
  ];

  installPhase = ''
    runHook preInstall
    install -Dm755 bin/opencode-rune "$out/bin/opencode-desktop"
    mkdir -p "$out/share/applications"
    cp -r share/icons "$out/share/"
    substitute share/applications/opencode-rune.desktop "$out/share/applications/opencode-rune.desktop" \
      --replace-fail /usr/bin/opencode-rune "$out/bin/opencode-desktop"

    # Rune copies its sidecar into a versioned staging directory. Keep the
    # store path intact when copied and let Rune query the actual CLI version.
    makeWrapper ${lib.getExe' opencode "opencode"} "$out/share/opencode-rune/opencode-cli"
    runHook postInstall
  '';

  postFixup = ''
    wrapProgram "$out/bin/opencode-desktop" \
      --set-default EXR_RUNE_BINARY ${dashboardClient} \
      --set-default EXR_NO_UPDATE_CHECK 1 \
      --add-flags "--plugin-dir ${dashboard}"
  '';

  meta = {
    description = "Native OpenCode desktop client built with Rune";
    homepage = "https://github.com/anomalyco/opencode-rune";
    mainProgram = "opencode-desktop";
    platforms = ["x86_64-linux"];
  };
})
