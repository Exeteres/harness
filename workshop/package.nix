{
  pkgs,
  configFile ? null,
  ycPackage ? pkgs.yandex-cloud,
}: let
  python = pkgs.python3.withPackages (ps: [ps.cryptography ps.pathspec]);
  credential = pkgs.writeShellScriptBin "git-credential-workshop" ''
    exec ${pkgs.gh}/bin/gh auth git-credential "$@"
  '';
  sources = pkgs.runCommand "workshop-cli" {} ''
    mkdir "$out"
    cp ${./workshop.py} "$out/workshop.py"
    cp ${./workspace.py} "$out/workspace.py"
    cp ${./receiver.py} "$out/receiver.py"
    cp ${./wait.py} "$out/wait.py"
    cp ${./dependencies.py} "$out/dependencies.py"
  '';
  workshop = pkgs.writeShellApplication {
    name = "workshop";
    runtimeInputs = [pkgs.openssh pkgs.rsync pkgs.git credential] ++ pkgs.lib.optional (ycPackage != null) ycPackage;
    text = ''
      ${pkgs.lib.optionalString (configFile != null) "export WORKSHOP_CONFIG=${pkgs.lib.escapeShellArg configFile}"}
      exec ${python}/bin/python ${sources}/workshop.py "$@"
    '';
  };
in
  workshop
