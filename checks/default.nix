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
  workshopPlugin = import ../plugins/workshop {
    inherit pkgs;
    configFile = "/run/workshop-test.json";
  };
  full =
    profile pkgs {
      enable = true;
      workboard.review.providers.example.command = ["/run/example-provider" "arg with spaces"];
      workshop.enable = true;
      workshop.configFile = "/run/workshop-test.json";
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
    test ! -e ${withoutBoard.home.path}/share/opencode-rune/plugins/workboard
    test -s ${withoutBoard.home.path}/share/opencode-rune/plugins/exetrouter-dashboard/plugin.toml
    touch "$out"
  '';
  workshop = import ./workshop.nix {
    inherit pkgs;
    plugin = workshopPlugin;
  };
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
      cmp ${../assets/_AGENTS.md} "$config/AGENTS.md"
      jq -e '.default_agent == "plan" and (.plugins | length == 2 and any(contains("exetrouter-opencode-server")))' "$config/opencode.json"
      workboard=$(jq -er '.plugins[] | select(contains("opencode-workboard-plugin"))' "$config/opencode.json")
      jq -e '.git.enable and .providers == {} and (.autoOpen | not)' "$workboard/server/review.json"
      touch "$out"
    '';
  desktop = pkgs.runCommand "harness-desktop" {nativeBuildInputs = [pkgs.jq];} ''
    profile=${full.home.path}
    config=${full.home-files}/.config/opencode
    test -x "$profile/bin/yc"
    test -x "$profile/bin/scrcpy"
    jq -e --arg workshop "${workshopPlugin}" '
      .plugins | length == 3 and index($workshop) != null and
        any(.[] | objects; (.package | contains("exetrouter-opencode-server")) and
          .options.exrConfig == "/home/harness/.config/exr/connections/selected.json")
    ' "$config/opencode.json"
    workboard=$(jq -er '.plugins[] | strings | select(contains("opencode-workboard-plugin"))' "$config/opencode.json")
    jq -e '.providers.example == {command:["/run/example-provider", "arg with spaces"],timeoutMs:30000,maxOutputBytes:16777216}' "$workboard/server/review.json"
    plugins="$profile/share/opencode-rune/plugins"
    for name in exetrouter-dashboard workboard; do
      grep -Fx "id = \"$name\"" "$plugins/$name/plugin.toml"
      test -s "$plugins/$name/init.js"
    done
    grep -F -- '--plugin-dir' "$profile/bin/opencode-desktop"
    grep -F EXR_RUNE_BINARY "$profile/bin/opencode-desktop"
    cmp ${../plugins/workshop/server/guidance.md} ${workshopPlugin}/guidance.md
    test -x "$profile/bin/opencode-desktop"
    test -x "$profile/bin/opencode"
    find -L "$profile/share/applications" -name '*.desktop' -exec grep -l 'Exec=.*opencode-desktop' {} + | grep .
    touch "$out"
  '';
}
