{
  pkgs,
  providerArgv ? [],
}:
pkgs.runCommand "opencode-workboard-plugin" {} ''
  mkdir -p "$out"
  cp -r --no-preserve=mode ${./server} "$out/server"
  cp -r ${./shared} "$out/shared"
  find "$out/server" -name '*.test.ts' -delete
  substituteInPlace "$out/server/vcs/git.ts" --replace-fail '["git"]' '["${pkgs.lib.getExe pkgs.git}"]'
  cp ${pkgs.writeText "provider-argv.json" (builtins.toJSON providerArgv)} "$out/server/provider-argv.json"
  test -s "$out/server/index.ts"
  cat > "$out/package.json" <<'EOF'
  {"name":"opencode-workboard","type":"module","exports":{".":"./server/index.ts"}}
  EOF
''
