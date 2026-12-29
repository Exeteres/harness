{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  dpkg,
  alsa-lib,
  at-spi2-core,
  cairo,
  cups,
  dbus,
  fontconfig,
  libGL,
  libdrm,
  libgbm,
  libx11,
  libxcomposite,
  libxcursor,
  libxdamage,
  libxfixes,
  libxi,
  libxkbcommon,
  libxrandr,
  nspr,
  nss,
  pango,
  vulkan-loader,
  wayland,
  opencode,
  dashboard,
  workboard,
  dashboardClient ? "${dashboard.client}/bin/exr",
}:
stdenv.mkDerivation (finalAttrs: {
  pname = "opencode-desktop";
  inherit (opencode) version;

  src = fetchurl {
    url = "https://opencode.ai/files/bin/${finalAttrs.version}/opencode-desktop-linux-amd64.deb";
    hash = "sha256-8yjzycZlOgNwX14uuWLpgZgYPzMggWq+EzzZyLlLDQ4=";
  };

  nativeBuildInputs = [autoPatchelfHook makeWrapper dpkg];
  unpackPhase = ''
    runHook preUnpack
    dpkg-deb -x "$src" .
    runHook postUnpack
  '';
  buildInputs = [stdenv.cc.cc.lib] ++ finalAttrs.runtimeDependencies;
  runtimeDependencies = map lib.getLib [
    alsa-lib
    at-spi2-core
    cairo
    cups
    dbus
    fontconfig
    libGL
    libdrm
    libgbm
    libx11
    libxcomposite
    libxcursor
    libxdamage
    libxfixes
    libxi
    libxkbcommon
    libxrandr
    nspr
    nss
    pango
    vulkan-loader
    wayland
  ];

  installPhase = ''
    runHook preInstall
    install -Dm755 usr/bin/opencode "$out/bin/opencode-desktop"
    mkdir -p "$out/share/applications"
    cp -r usr/share/icons usr/share/doc "$out/share/"
    for desktopFile in usr/share/applications/*.desktop; do
      substitute "$desktopFile" "$out/share/applications/$(basename "$desktopFile")" \
        --replace-fail /usr/bin/opencode "$out/bin/opencode-desktop"
    done

    # Rune copies its sidecar into a versioned staging directory. Keep the
    # store path intact when copied and let Rune query the actual CLI version.
    makeWrapper ${lib.getExe' opencode "opencode"} "$out/share/opencode/opencode-cli"
    cp usr/share/opencode/opencode-cli.version "$out/share/opencode/"
    cp -r usr/share/opencode/i18n "$out/share/opencode/"
    # Rune scans one --plugin-dir for child directories with plugin.toml.
    mkdir -p "$out/share/opencode/plugins"
    ln -s ${dashboard} "$out/share/opencode/plugins/exetrouter-dashboard"
    ${lib.optionalString (workboard != null) ''ln -s ${workboard} "$out/share/opencode/plugins/workboard"''}
    runHook postInstall
  '';

  postFixup = ''
    wrapProgram "$out/bin/opencode-desktop" \
      --set-default EXR_RUNE_BINARY ${dashboardClient} \
      --set-default EXR_NO_UPDATE_CHECK 1 \
      --add-flags "--plugin-dir $out/share/opencode/plugins"
  '';

  meta = {
    description = "Native OpenCode desktop client built with Rune";
    homepage = "https://opencode.ai/";
    mainProgram = "opencode-desktop";
    platforms = ["x86_64-linux"];
  };
})
