{
  pkgs,
  exetrouter,
}: let
  packages = exetrouter.packages.${pkgs.stdenv.hostPlatform.system};
in
  packages.exetrouter-opencode-rune-plugin.overrideAttrs (old: {
    passthru = (old.passthru or {}) // {client = packages.exetrouter;};
  })
