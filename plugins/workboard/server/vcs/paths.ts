export function reviewPath(path: string) {
  return typeof path === "string" && path.length <= 4096 && !/[\x00\\]/.test(path) &&
    path.split("/").every(part => !!part && part !== "." && part !== ".." &&
      !/^(?:\.git|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.npmrc|\.netrc|\.pypirc|\.env|credentials?|secrets?|id_(?:rsa|ed25519|ecdsa|dsa))(?:\.|$)/i.test(part) &&
      !/\.(?:pem|key|p12|pfx|tfstate|kubeconfig|enc)(?:\.|$)/i.test(part))
}
