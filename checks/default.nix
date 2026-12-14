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
      workboard.providerArgv = ["/run/example-provider" "arg with spaces"];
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
      jq -e '. == []' "$workboard/server/provider-argv.json"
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
    jq -e '. == ["/run/example-provider", "arg with spaces"]' "$workboard/server/provider-argv.json"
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
