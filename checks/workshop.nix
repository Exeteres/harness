{
  pkgs,
  plugin,
}:
pkgs.runCommand "workshop-tests" {
  nativeBuildInputs = [pkgs.git pkgs.bun pkgs.jq pkgs.util-linux];
  WORKSHOP_PLUGIN = plugin;
} ''
  export HOME="$TMPDIR"
  mkdir -p plugins/workshop checks
  cp -r --no-preserve=mode ${../plugins/workshop/server} plugins/workshop/server
  cp ${./workshop-codemode.test.ts} checks/workshop-codemode.test.ts
  cmp "$WORKSHOP_PLUGIN/runtime/index.ts" plugins/workshop/server/runtime/index.ts
  bun test plugins/workshop/server/runtime
  bun test checks/workshop-codemode.test.ts
  touch "$out"
''
