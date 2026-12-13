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
  # Rune dev-610 needs the experimental session context usage and raw APIs.
  version = "2.5.1";

  src = fetchurl {
    url = "https://github.com/anomalyco/opencode/releases/download/v${finalAttrs.version}/opencode-linux-x64.tar.gz";
    hash = "sha256-RPufs95hHJjqQqH1tfwBaVIET2mvr9OSuG+Ge2QpHe8=";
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
