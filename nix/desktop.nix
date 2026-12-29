desktop: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.programs.harness;
  exr = config.programs.opencode.exr or {};
  managedPlugin =
    lib.findFirst (
      plugin: builtins.isAttrs plugin && (plugin.package or null) == toString exr.package
    ) {}
    config.programs.opencode.settings.plugins;
  connection = managedPlugin.options or {};
  profilePath =
    if exr.connection == "default"
    then "exr/config.json"
    else "exr/connections/${exr.connection}.json";
  dashboardBinary = connection.exrBinary or (lib.getExe' config.programs.exetrouter.package "exr");
  dashboardConfig = connection.exrConfig or "${config.xdg.configHome}/${profilePath}";
  dashboardClient = pkgs.writeShellScript "exr-rune-client" ''
    exec ${lib.escapeShellArg dashboardBinary} --config ${lib.escapeShellArg dashboardConfig} "$@"
  '';
in {
  options.programs.harness.desktop.enable = lib.mkOption {
    type = lib.types.bool;
    default = true;
    description = "Install OpenCode Rune Desktop alongside the CLI.";
  };
  config = lib.mkIf (cfg.enable && cfg.desktop.enable) {
    home.packages = [
      (desktop.override ({opencode = config.programs.opencode.package;}
        // lib.optionalAttrs (!cfg.workboard.enable) {workboard = null;}
        // lib.optionalAttrs (exr.enable or false) {
          inherit dashboardClient;
        }))
    ];
  };
}
