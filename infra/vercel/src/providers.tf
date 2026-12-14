terraform {
  required_providers {
    vercel = {
      source  = "vercel/vercel"
      version = "5.31.0"
    }
  }
}

provider "vercel" {
  api_token = var.VERCEL_TOKEN
}
