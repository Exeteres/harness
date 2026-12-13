{
  description = "Exeteres' OpenCode harness";

  inputs = {
    nixpkgs.url = "nixpkgs/nixos-unstable";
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
    desktop = pkgs.callPackage ./nix/packages/opencode-rune.nix {
      opencode = cli;
      inherit dashboard;
    };
    exrPlugin = pkgs.callPackage ./plugins/exetrouter {inherit exetrouter;};
  in {
    homeManagerModules.default = import ./nix/module.nix {inherit cli desktop exrPlugin;};
    packages.${system} = {
      opencode = cli;
      opencode-rune = desktop;
      exetrouter-opencode-plugin = exrPlugin;
      exetrouter-dashboard = dashboard;
      default = desktop;
    };
    checks.${system} = import ./checks {
      inherit pkgs home-manager;
      module = self.homeManagerModules.default;
    };
    formatter.${system} = pkgs.alejandra;
    devShells.${system}.default = pkgs.mkShellNoCC {
      packages = [pkgs.alejandra pkgs.nil cli];
    };
  };
}
