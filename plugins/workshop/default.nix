{
  pkgs,
  configFile ? null,
}: let
  inherit (pkgs) lib;
  configArg = lib.escapeShellArg (
    if configFile == null
    then "undefined"
    else builtins.toJSON configFile
  );
  runnerPath = lib.makeBinPath (with pkgs; [yandex-cloud git openssh rsync scrcpy util-linux coreutils]);
in
  assert configFile == null || (builtins.isString configFile && lib.hasPrefix "/" configFile);
    pkgs.runCommand "opencode-workshop-plugin" {} ''
      mkdir -p "$out/runtime"
      substitute ${./server/index.ts} "$out/index.ts" \
        --replace-fail '"@config@"' ${configArg} \
        --replace-fail @adb@ ${lib.getExe' pkgs.android-tools "adb"} \
        --replace-fail @runner@ "$out/workshop-runner"
      substitute ${./server/runner.ts} "$out/runner.ts" \
        --replace-fail '"@config@"' ${configArg} \
        --replace-fail @adb@ ${lib.getExe' pkgs.android-tools "adb"}
      cat > "$out/workshop-runner" <<EOF
      #!${pkgs.runtimeShell}
      export PATH="${runnerPath}:\$PATH"
      exec ${lib.getExe pkgs.bun} "$out/runner.ts" "\$@"
      EOF
      chmod +x "$out/workshop-runner"
      for module in ${./server/runtime}/*.ts; do
        case "$module" in
          *.test.ts) continue ;;
        esac
        cp "$module" "$out/runtime/"
      done
      cp ${./server/guidance.md} "$out/guidance.md"
      cat > "$out/package.json" <<'EOF'
      {"name":"opencode-workshop","type":"module","exports":{".":"./index.ts"}}
      EOF
    ''
