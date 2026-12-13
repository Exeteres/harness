{
  pkgs,
  exetrouter,
  runCommand,
}: let
  src = exetrouter + "/clients/opencode-rune";
  manifest = builtins.fromTOML (builtins.readFile (src + "/plugin.toml"));
  client = pkgs.callPackage (exetrouter + "/nix/package.nix") {};
in
  runCommand "${manifest.id}-${manifest.version}" {passthru = {inherit client;};} ''
    mkdir -p "$out"
    cp ${src}/plugin.toml ${src}/*.js "$out/"
  ''
