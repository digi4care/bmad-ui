terraform {
  required_providers {
    vercel = {
      source  = "vercel/vercel"
      version = "5.33.1"
    }
  }
}

provider "vercel" {
  api_token = var.VERCEL_TOKEN
}
