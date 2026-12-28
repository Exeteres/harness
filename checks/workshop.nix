{
  pkgs,
  home-manager,
  module,
}: let
  profile = username: workshop:
    (home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        module
        {
          home = {
            inherit username;
            homeDirectory = "/home/${username}";
            stateVersion = "25.11";
          };
          programs.harness = {
            enable = true;
            desktop.enable = false;
            inherit workshop;
            settings.instructions = ["/etc/team.md"];
          };
        }
      ];
    }).config;
  disabled = profile "offline" {};
  alice = profile "alice" {enable = true;};
  bob = profile "bob" {
    enable = true;
    configFile = "/run/team/bob config.json";
    ycPackage = null;
  };
  python = pkgs.python3.withPackages (ps: [ps.cryptography ps.pathspec]);
in
  pkgs.runCommand "harness-workshop" {nativeBuildInputs = [pkgs.git pkgs.jq python];} ''
    export HOME="$TMPDIR/home" PYTHONDONTWRITEBYTECODE=1
    mkdir -p "$HOME"
    test ! -e ${disabled.home.path}/bin/workshop
    jq -e '.instructions == ["/etc/team.md"]' ${disabled.home-files}/.config/opencode/opencode.json
    for config in ${alice.home-files} ${bob.home-files}; do
      jq -e '.instructions | (index("/etc/team.md") != null) and any(endswith("/guidance.md"))' "$config/.config/opencode/opencode.json"
    done
    ${alice.home.path}/bin/workshop --help
    if ${alice.home.path}/bin/workshop true 2>error; then exit 1; fi
    grep -F "$HOME/.config/workshop/config.json" error
    if ${bob.home.path}/bin/workshop true 2>error; then exit 1; fi
    grep -F '/run/team/bob config.json' error
    python ${../workshop}/test_checkout.py
    python ${../workshop}/test_selection.py
    python ${../workshop}/test_config.py
    python ${../workshop}/test_result.py
    python ${../workshop}/test_reservations.py
    touch "$out"
  ''
