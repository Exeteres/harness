{
  lib,
  stdenvNoCC,
  fetchurl,
  autoPatchelfHook,
  makeBinaryWrapper,
  ripgrep,
  wayland,
}:
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "opencode";
  version = "2.6.7";

  src = fetchurl {
    url = "https://github.com/anomalyco/opencode/releases/download/v${finalAttrs.version}/opencode-linux-x64.tar.gz";
    hash = "sha256-Uoyo8x4SYKwS46GJgidjf+xSVP0ChvC1bb50C4uochc=";
  };

  sourceRoot = ".";
  nativeBuildInputs = [autoPatchelfHook makeBinaryWrapper];
  dontStrip = true;
  installPhase = ''
    runHook preInstall
    install -Dm755 opencode "$out/bin/opencode"
    runHook postInstall
  '';
  postFixup = ''
    wrapProgram "$out/bin/opencode" \
      --prefix PATH : ${lib.makeBinPath [ripgrep]} \
      --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath [wayland]}
    ln -s opencode "$out/bin/opencode2"
  '';
  meta = {
    mainProgram = "opencode";
    platforms = ["x86_64-linux"];
    license = lib.licenses.mit;
  };
})
