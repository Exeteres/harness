{
  pkgs,
  home-manager,
  module,
}: let
  freePkgs = import pkgs.path {
    inherit (pkgs.stdenv.hostPlatform) system;
    config.allowUnfree = false;
  };
  profile = profilePkgs: settings:
    (home-manager.lib.homeManagerConfiguration {
      pkgs = profilePkgs;
      modules = [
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
  disabled = profile freePkgs {};
  headless = profile freePkgs {
    enable = true;
    desktop.enable = false;
    settings.default_agent = "plan";
  };
  workshopPlugin = import ../plugins/workshop {
    inherit pkgs;
    configFile = "/run/workshop-test.json";
  };
  full = profile pkgs {
    enable = true;
    workshop.enable = true;
    workshop.configFile = "/run/workshop-test.json";
  };
in {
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
      jq -e '.default_agent == "plan" and (.plugins | length == 1 and (.[0] | contains("exetrouter-opencode-server")))' "$config/opencode.json"
      touch "$out"
    '';
  desktop = pkgs.runCommand "harness-desktop" {nativeBuildInputs = [pkgs.jq];} ''
    profile=${full.home.path}
    config=${full.home-files}/.config/opencode
    test -x "$profile/bin/yc"
    test -x "$profile/bin/scrcpy"
    jq -e --arg workshop "${workshopPlugin}" '
      .plugins | length == 2 and index($workshop) != null and any(contains("exetrouter-opencode-server"))
    ' "$config/opencode.json"
    cmp ${../plugins/workshop/server/guidance.md} ${workshopPlugin}/guidance.md
    test -x "$profile/bin/opencode-desktop"
    test -x "$profile/bin/opencode"
    find -L "$profile/share/applications" -name '*.desktop' -exec grep -l 'Exec=.*opencode-desktop' {} + | grep .
    touch "$out"
  '';
}
