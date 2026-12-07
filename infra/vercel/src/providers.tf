terraform {
  required_providers {
    vercel = {
      source  = "vercel/vercel"
      version = "5.30.0"
    }
  }
}

provider "vercel" {
  api_token = var.VERCEL_TOKEN
}
