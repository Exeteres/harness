{
  pkgs,
  configFile ? null,
  endpoint ? null,
  operatorAccount ? null,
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
    runtimeInputs = [pkgs.openssh pkgs.rsync pkgs.git pkgs.gh pkgs.keyutils] ++ pkgs.lib.optional (ycPackage != null) ycPackage;
    text = ''
      ${pkgs.lib.optionalString (configFile != null) "export WORKSHOP_CONFIG=${pkgs.lib.escapeShellArg configFile}"}
      ${pkgs.lib.optionalString (endpoint != null) "export WORKSHOP_ENDPOINT=${pkgs.lib.escapeShellArg endpoint}"}
      ${pkgs.lib.optionalString (operatorAccount != null) "export WORKSHOP_OPERATOR_ACCOUNT=${pkgs.lib.escapeShellArg operatorAccount}"}
      exec ${python}/bin/python ${sources}/workshop.py "$@"
    '';
  };
in
  workshop
