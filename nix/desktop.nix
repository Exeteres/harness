desktop: {
  config,
  lib,
  ...
}: let
  cfg = config.programs.harness;
in {
  options.programs.harness.desktop.enable = lib.mkOption {
    type = lib.types.bool;
    default = true;
    description = "Install OpenCode Rune Desktop alongside the CLI.";
  };
  config = lib.mkIf (cfg.enable && cfg.desktop.enable) {
    home.packages = [
      (desktop.override {opencode = config.programs.opencode.package;})
    ];
  };
}
