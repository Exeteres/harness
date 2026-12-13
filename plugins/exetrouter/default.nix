{
  pkgs,
  exetrouter,
  jq,
}: let
  upstream = pkgs.callPackage (exetrouter + "/nix/opencode-plugin.nix") {};
in
  upstream.overrideAttrs (old: {
    pname = "exetrouter-opencode-server";
    meta = old.meta // {description = "ExetRouter provider and RPC for OpenCode V2";};
    # Reuse the pinned npm dependencies and upstream install checks. Skip Vite
    # and the desktop suite, which requires the experimental GUI bundle.
    dontNpmBuild = true;
    doCheck = false;
    installPhase = ''
      runHook preInstall
      npm prune --omit=dev --ignore-scripts --offline
      mkdir -p "$out/src"
      cp -r node_modules "$out/"
      cp src/{index,catalog,options,replay,rpc,schemas,session-account}.ts "$out/src/"
      ${jq}/bin/jq 'del(.exports["./gui-experimental"], .scripts, .devDependencies) | .files = ["src"]' package.json > "$out/package.json"
      runHook postInstall
    '';
  })
