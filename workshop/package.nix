{
  pkgs,
  configFile ? null,
  requestBucket ? null,
  ycPackage ? pkgs.yandex-cloud,
}: let
  python = pkgs.python3.withPackages (ps: [ps.cryptography ps.pathspec]);
  relay = pkgs.buildGoModule {
    pname = "workshop-git-relay";
    version = "1";
    src = ./git-relay;
    vendorHash = null;
  };
  sources = pkgs.runCommand "workshop-cli" {} ''
    mkdir "$out"
    cp ${./workshop.py} "$out/workshop.py"
    cp ${./workspace.py} "$out/workspace.py"
    cp ${./checkout.py} "$out/checkout.py"
    cp ${./receiver.py} "$out/receiver.py"
    cp ${./reservations.py} "$out/reservations.py"
    cp ${./wait.py} "$out/wait.py"
    cp ${./git_pull.py} "$out/git_pull.py"
    ln -s ${relay}/bin/git-relay "$out/git-relay"
  '';
  workshop = pkgs.writeShellApplication {
    name = "workshop";
    runtimeInputs = [pkgs.openssh pkgs.rsync pkgs.git pkgs.gh] ++ pkgs.lib.optional (ycPackage != null) ycPackage;
    text = ''
      ${pkgs.lib.optionalString (configFile != null) "export WORKSHOP_CONFIG=${pkgs.lib.escapeShellArg configFile}"}
      ${pkgs.lib.optionalString (requestBucket != null) "export WORKSHOP_REQUEST_BUCKET=${pkgs.lib.escapeShellArg requestBucket}"}
      exec ${python}/bin/python ${sources}/workshop.py "$@"
    '';
  };
in
  workshop
