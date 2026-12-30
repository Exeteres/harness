{
  pkgs,
  home-manager,
  exetrouter,
  module,
}: let
  freePkgs = import pkgs.path {
    inherit (pkgs.stdenv.hostPlatform) system;
    config.allowUnfree = false;
  };
  profile = profilePkgs: settings: extraModules:
    (home-manager.lib.homeManagerConfiguration {
      pkgs = profilePkgs;
      modules =
        extraModules
        ++ [
          module
          {
            home = {
              username = "harness";
              homeDirectory = "/home/harness";
              stateVersion = "25.11";
            };
            programs.harness = settings;
          }
        ];
    }).config;
  disabled = profile freePkgs {} [];
  withoutBoard = profile freePkgs {
    enable = true;
    workboard.enable = false;
  } [];
  example = id: {command = ["${pkgs.bun}/bin/bun" "${./provider.ts}" id "literal $HOME ; *"];};
  configured = git:
    profile freePkgs {
      enable = true;
      desktop.enable = false;
      workboard.review = {
        autoOpen = true;
        git = {
          enable = git;
          executable = "${pkgs.writeShellScript "configured-git" ''
            touch "$TMPDIR/git-used"
            exec ${pkgs.git}/bin/git "$@"
          ''}";
          repositories = ["/example"];
          base = "HEAD";
        };
        providers = {
          left = example "left";
          right =
            (example "right")
            // {
              timeoutMs = 5000;
              maxOutputBytes = 8192;
            };
          broken = (example "broken") // {maxOutputBytes = 8;};
          slow = (example "slow") // {timeoutMs = 50;};
        };
      };
    } [];
  headless = profile freePkgs {
    enable = true;
    desktop.enable = false;
    settings.default_agent = "plan";
  } [];
  full =
    profile pkgs {
      enable = true;
      workboard.review.providers.example.command = ["/run/example-provider" "arg with spaces"];
    } [
      exetrouter.homeManagerModules.default
      {
        programs.exetrouter = {
          enable = true;
          connections.selected = {
            mode = "standalone";
            autoStart = false;
          };
        };
        programs.opencode.exr = {
          enable = true;
          connection = "selected";
        };
      }
    ];
in {
  workboard = import ./workboard.nix {inherit pkgs;};
  providers = pkgs.runCommand "workboard-providers" {nativeBuildInputs = [pkgs.git pkgs.bun pkgs.jq];} ''
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME"
    git init -q checkout
    for mode in custom mixed; do
      case "$mode" in
        custom) config=${(configured false).home-files}/.config/opencode/opencode.json ;;
        mixed) config=${(configured true).home-files}/.config/opencode/opencode.json ;;
      esac
      export WORKBOARD_PLUGIN=$(jq -er '.plugins[] | strings | select(contains("opencode-workboard-plugin"))' "$config")
      bun ${./providers.ts} "$mode"
      if [ "$mode" = custom ]; then test ! -e "$TMPDIR/git-used"; else test -e "$TMPDIR/git-used"; fi
    done
    touch "$out"
  '';
  without-workboard = pkgs.runCommand "harness-without-workboard" {nativeBuildInputs = [pkgs.jq];} ''
    jq -e '.plugins | all(.[]; tostring | contains("workboard") | not)' ${withoutBoard.home-files}/.config/opencode/opencode.json
    test ! -e ${withoutBoard.home.path}/share/opencode/plugins/workboard
    test -s ${withoutBoard.home.path}/share/opencode/plugins/exetrouter-dashboard/plugin.toml
    touch "$out"
  '';
  cli = assert !disabled.programs.opencode.enable;
  assert !(disabled.xdg.configFile ? "opencode/AGENTS.md");
    pkgs.runCommand "harness-cli" {nativeBuildInputs = [pkgs.jq];} ''
      profile=${headless.home.path}
      config=${headless.home-files}/.config/opencode
      test ! -e "$profile/bin/opencode-desktop"
      test ! -e "$profile/bin/yc"
      test ! -e "$profile/bin/scrcpy"
      export HOME="$TMPDIR"
      "$profile/bin/opencode" --version
      "$profile/bin/openspec" --version
      test -s "$config/skills/openspec/SKILL.md"
      for skill in propose explore new-change continue-change apply-change update-change ff-change \
        sync-specs archive-change bulk-archive-change verify-change onboard; do
        test -s "$config/skills/openspec-$skill/SKILL.md"
      done
      cmp ${../assets/_AGENTS.md} "$config/AGENTS.md"
      jq -e --rawfile rules ${../assets/review.md} '
        .commands.review | .subagent == false and .agent == null and
        (.template | contains("$ARGUMENTS") and contains($rules))
      ' "$config/opencode.json"
      for agent in coordinator coordinator-complex; do
        grep -F 'Launch a fresh, independent `complex` subagent' "$config/agents/$agent.md"
        grep -Fx 'mode: primary' "$config/agents/$agent.md"
        grep -F 'Use `explore`' "$config/agents/$agent.md"
        grep -F 'Read and edit documentation yourself' "$config/agents/$agent.md"
        grep -F 'Workers may update documentation affected by their own work.' "$config/agents/$agent.md"
      done
      grep -F 'when `general` has demonstrated' "$config/agents/coordinator.md"
      grep -F 'Use `complex` for every other delegated task' "$config/agents/coordinator-complex.md"
      jq -e '.default_agent == "plan" and (.plugins | length == 2 and any(contains("exetrouter-opencode-server")))' "$config/opencode.json"
      workboard=$(jq -er '.plugins[] | select(contains("opencode-workboard-plugin"))' "$config/opencode.json")
      jq -e '.git.enable and .providers == {} and (.autoOpen | not)' "$workboard/server/review.json"
      touch "$out"
    '';
  desktop = pkgs.runCommand "harness-desktop" {nativeBuildInputs = [pkgs.jq];} ''
    profile=${full.home.path}
    config=${full.home-files}/.config/opencode
    jq -e '
      .plugins | length == 2 and
        any(.[] | objects; (.package | contains("exetrouter-opencode-server")) and
          .options.transport == "websocket" and .options.baseURL == "http://127.0.0.1:8787/v1")
    ' "$config/opencode.json"
    workboard=$(jq -er '.plugins[] | strings | select(contains("opencode-workboard-plugin"))' "$config/opencode.json")
    jq -e '.providers.example == {command:["/run/example-provider", "arg with spaces"],timeoutMs:30000,maxOutputBytes:16777216}' "$workboard/server/review.json"
    plugins="$profile/share/opencode/plugins"
    for name in exetrouter-dashboard workboard; do
      grep -Fx "id = \"$name\"" "$plugins/$name/plugin.toml"
      test -s "$plugins/$name/init.js"
    done
    grep -F -- '--plugin-dir' "$profile/bin/opencode-desktop"
    grep -F EXR_RUNE_BINARY "$profile/bin/opencode-desktop"
    test -x "$profile/bin/opencode-desktop"
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME"
    "$profile/share/opencode/opencode-cli" --version
    test -x "$profile/bin/opencode"
    find -L "$profile/share/applications" -name '*.desktop' -exec grep -l 'Exec=.*opencode-desktop' {} + | grep .
    touch "$out"
  '';
}
