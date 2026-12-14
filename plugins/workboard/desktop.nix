{pkgs}:
pkgs.runCommand "opencode-workboard-rune-plugin" {
  nativeBuildInputs = [pkgs.esbuild];
} ''
  mkdir -p workboard "$out"
  cp -r ${./desktop} workboard/desktop
  cp -r ${./review} workboard/review
  cp -r ${./shared} workboard/shared
  cd workboard/desktop
  cp plugin.toml "$out/"
  cp -r icons "$out/"
  for entry in init app; do
    if test -f "$entry.ts"; then
      esbuild "$entry.ts" --bundle --platform=neutral --format=cjs --target=es2020 \
        --external:'@opencode/*' --outfile="$out/$entry.js"
    fi
  done
  test -s "$out/init.js"
''
