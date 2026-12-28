{
  cli,
  desktop,
  exrPlugin,
  openspec,
}: {
  config,
  lib,
  pkgs,
  ...
}: {
  imports = [
    (import ./opencode.nix cli)
    (import ./desktop.nix desktop)
    ./assets.nix
    (import ./plugins.nix exrPlugin)
  ];

  options.programs.harness.enable = lib.mkEnableOption "the OpenCode harness";

  config = lib.mkIf config.programs.harness.enable {
    home.packages = [openspec];
    xdg.configFile."opencode/skills" = {
      recursive = true;
      source =
        pkgs.runCommand "openspec-skills" {
          nativeBuildInputs = [openspec];
          profile = builtins.toJSON {
            profile = "custom";
            workflows = ["propose" "explore" "new" "continue" "apply" "update" "ff" "sync" "archive" "bulk-archive" "verify" "onboard"];
          };
        } ''
          export HOME="$TMPDIR/home" OPENSPEC_TELEMETRY=0 CI=1
          mkdir -p "$HOME/.config/openspec" project
          echo "$profile" > "$HOME/.config/openspec/config.json"
          timeout 30 openspec init project --tools opencode --scope project --profile custom --no-animation >init.log 2>&1 || {
            tail -c 2000 init.log >&2
            exit 1
          }
          mkdir -p "$out"
          cp -r project/.agents/skills/openspec* "$out/"
        '';
    };
    assertions = [
      {
        assertion = pkgs.stdenv.hostPlatform.system == "x86_64-linux";
        message = "The harness currently targets x86_64-linux.";
      }
    ];
  };
}
