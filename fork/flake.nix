{
  description = "The tieo/t3code fork's server, relay connector and tools, with NixOS and home-manager modules";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
    in
    {
      packages.${system} = import ./nix/packages.nix { inherit pkgs; } // {
        default = self.packages.${system}.t3-server;
      };

      nixosModules.t3code = ./nix/nixos-module.nix;
      nixosModules.default = self.nixosModules.t3code;
      homeManagerModules.t3code = ./nix/home-module.nix;
      homeManagerModules.default = self.homeManagerModules.t3code;

      checks.${system}.tools = pkgs.runCommand "t3-tools-tests" {
        nativeBuildInputs = [ pkgs.nodejs_22 pkgs.python3 ];
      } ''
        cp -r ${./tools} tools
        chmod -R u+w tools
        cd tools
        HOME=$TMPDIR node --test *.test.cjs
        touch $out
      '';
    };
}
