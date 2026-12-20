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
    assertions = [
      {
        assertion = pkgs.stdenv.hostPlatform.system == "x86_64-linux";
        message = "The harness currently targets x86_64-linux.";
      }
    ];
  };
}
