{
  description = "Exeteres' OpenCode harness";

  inputs = {
    nixpkgs.url = "nixpkgs/nixos-unstable";
    openspec = {
      url = "github:Fission-AI/OpenSpec/v2.4.1";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    exetrouter = {
      url = "github:mocki-toki/exetrouter/7927907eb0b33da75ea22ba970bdd12f068fff18";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.home-manager.follows = "home-manager";
    };
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = {
    self,
    nixpkgs,
    home-manager,
    openspec,
    exetrouter,
    ...
  }: let
    system = "x86_64-linux";
    pkgs = import nixpkgs {
      inherit system;
      config.allowUnfreePredicate = pkg: nixpkgs.lib.getName pkg == "yandex-cloud";
    };
    cli = pkgs.callPackage ./nix/packages/opencode.nix {};
    dashboard = pkgs.callPackage ./plugins/exetrouter/desktop.nix {inherit exetrouter;};
    workboard = import ./plugins/workboard/desktop.nix {inherit pkgs;};
    desktop = pkgs.callPackage ./nix/packages/opencode-rune.nix {
      opencode = cli;
      inherit dashboard workboard;
    };
    exrPlugin = pkgs.callPackage ./plugins/exetrouter {inherit exetrouter;};
  in {
    homeManagerModules.default = {
      imports = [
        (import ./nix/module.nix {
          inherit cli desktop exrPlugin;
          openspec = openspec.packages.${system}.default;
        })
        ./workshop/module.nix
      ];
    };
    packages.${system} = {
      opencode = cli;
      workshop = import ./workshop/package.nix {inherit pkgs;};
      opencode-rune = desktop;
      exetrouter-opencode-plugin = exrPlugin;
      exetrouter-dashboard = dashboard;
      workboard-opencode-plugin = import ./plugins/workboard {inherit pkgs;};
      workboard-rune-plugin = workboard;
      default = desktop;
    };
    checks.${system} = let
      args = {
        inherit pkgs home-manager;
        module = self.homeManagerModules.default;
      };
    in
      (import ./checks (args // {inherit exetrouter;}))
      // {
        workshop = import ./checks/workshop.nix args;
      };
    formatter.${system} = pkgs.alejandra;
    devShells.${system}.default = pkgs.mkShellNoCC {
      packages = [pkgs.alejandra pkgs.nil cli];
    };
  };
}
