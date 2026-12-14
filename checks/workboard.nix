{pkgs}:
pkgs.runCommand "workboard-tests" {
  nativeBuildInputs = [pkgs.git pkgs.bun];
  WORKBOARD_PLUGIN = import ../plugins/workboard {inherit pkgs;};
  WORKBOARD_RUNE = import ../plugins/workboard/desktop.nix {inherit pkgs;};
} ''
  export HOME="$TMPDIR/home" RUNE_DIRS_ROOT="$TMPDIR/rune"
  mkdir -p "$HOME" plugins checks
  cp -r --no-preserve=mode ${../plugins/workboard} plugins/workboard
  cp ${./workboard.test.ts} checks/workboard.test.ts
  bun test ./checks/workboard.test.ts
  bun test ./plugins/workboard
  touch "$out"
''
