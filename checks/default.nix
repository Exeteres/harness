{
  pkgs,
  home-manager,
  module,
}: let
  profile = settings:
    (home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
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
  disabled = profile {};
  headless = profile {
    enable = true;
    desktop.enable = false;
    settings.default_agent = "plan";
  };
  full = profile {enable = true;};
in {
  workshop = import ./workshop.nix {
    inherit pkgs;
    plugin = import ../plugins/workshop {
      inherit pkgs;
      configFile = "/run/workshop-test.json";
    };
  };
  cli = assert !disabled.programs.opencode.enable;
  assert !(disabled.xdg.configFile ? "opencode/AGENTS.md");
    pkgs.runCommand "harness-cli" {nativeBuildInputs = [pkgs.jq];} ''
      profile=${headless.home.path}
      config=${headless.home-files}/.config/opencode
      test ! -e "$profile/bin/opencode-desktop"
      export HOME="$TMPDIR"
      "$profile/bin/opencode" --version
      cmp ${../assets/_AGENTS.md} "$config/AGENTS.md"
      jq -e '.default_agent == "plan"' "$config/opencode.json"
      touch "$out"
    '';
  desktop = pkgs.runCommand "harness-desktop" {} ''
    profile=${full.home.path}
    test -x "$profile/bin/opencode-desktop"
    test -x "$profile/bin/opencode"
    find -L "$profile/share/applications" -name '*.desktop' -exec grep -l 'Exec=.*opencode-desktop' {} + | grep .
    touch "$out"
  '';
}
