{
  pkgs,
  review ? {
    autoOpen = false;
    autoOpenDirectory = null;
    git = {
      enable = true;
      executable = "${pkgs.git}/bin/git";
      repositories = [];
      base = null;
    };
    providers = {};
  },
}: let
  client = pkgs.fetchurl {
    url = "https://registry.npmjs.org/@opencode/client/-/client-2.5.1.tgz";
    hash = "sha256-Yh56NPkCJAcrBjnBzg0V/ZM89AqHWsXr1QkcUhYqoe0=";
  };
in
  pkgs.runCommand "opencode-workboard-plugin" {} ''
    mkdir -p "$out/node_modules/@opencode/client"
    tar -xzf ${client} --strip-components=1 -C "$out/node_modules/@opencode/client"
    cp -r --no-preserve=mode ${./server} "$out/server"
    cp -r ${./shared} "$out/shared"
    mkdir "$out/review"
    cp ${./review/context.ts} "$out/review/context.ts"
    cp ${./review/diff.ts} "$out/review/diff.ts"
    find "$out/server" -name '*.test.ts' -delete
    cp ${pkgs.writeText "review.json" (builtins.toJSON review)} "$out/server/review.json"
    test -s "$out/server/index.ts"
    cat > "$out/package.json" <<'EOF'
    {"name":"opencode-workboard","type":"module","exports":{".":"./server/index.ts"}}
    EOF
  ''
