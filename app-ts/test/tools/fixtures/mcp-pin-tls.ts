/**
 * Self-signed test certificate/key for hostname mcp-pin.test (SAN DNS:mcp-pin.test).
 * Used only by hermetic local TLS tests (SNI / certificate verification); never
 * used outside tests. Kept as TS string constants so the repo's *.pem ignore rule
 * cannot drop the fixture from a clean checkout.
 */
export const MCP_PIN_TEST_CERT = [
  "-----BEGIN CERTIFICATE-----\r",
  "MIIDKDCCAhCgAwIBAgIUTFkXy0QSfBh15tsJj5GlfdFXyqowDQYJKoZIhvcNAQEL\r",
  "BQAwFzEVMBMGA1UEAwwMbWNwLXBpbi50ZXN0MB4XDTI2MTIxNjA4MjAyMVoXDTM2\r",
  "MTIxMzA4MjAyMVowFzEVMBMGA1UEAwwMbWNwLXBpbi50ZXN0MIIBIjANBgkqhkiG\r",
  "9w0BAQEFAAOCAQ8AMIIBCgKCAQEArdUin0MLn/d5B3/8ltr8CaU2+VYVrZok5gtX\r",
  "w+lIPTa/trhQIpz4hOrGoCeZRVOhkcVriOVZdkKxZM8Vl5hAXfDZXZjB9fspj+Sn\r",
  "bl17Sv60ELHKxDhiRuJjY/0DgCeHQ3O52GW6lc+fLWvCoLbUeNSRfj2O2wJK4NSg\r",
  "O/V0M/X/9h9u+yHgBI1I+zjCZq8CQ9d2qVhy3S2/wfpCkY9VZOmqEUbqgz8l1Gpn\r",
  "vcxOJ6Zmlvu/y+Z3OyYdGpUoF7/toRPPIzvOR7mcSfHG8sNHQD6apUi0ICO8Qfqf\r",
  "Uq/XPdFz9Uc51XEZrNMhwMF+uwpAy3TdCDd0uczoPX++h3YJYQIDAQABo2wwajAd\r",
  "BgNVHQ4EFgQUUs0Luxw61hAdB9FmoxWE57G0eUUwHwYDVR0jBBgwFoAUUs0Luxw6\r",
  "1hAdB9FmoxWE57G0eUUwDwYDVR0TAQH/BAUwAwEB/zAXBgNVHREEEDAOggxtY3At\r",
  "cGluLnRlc3QwDQYJKoZIhvcNAQELBQADggEBADrApo4wahfFx9PCmL5LoXGRoBTB\r",
  "q7wIBFIpE1xN3BPLJK+sUM4TnBFmZO5VlZPS893/u1Jus+2YEC9w5coYbqFN4eRp\r",
  "K0lcny4AEQ86vb4yKyqzh0WQdMGtxRr7c9yohyBXHI0WqMnbLfxOW9UPD8AO9mGv\r",
  "knmic3BAsl7evTiStgnN2NSXyDPzl+h2mAyFieWBl0m/AQc0Z7Or4dtLVoWfRd+T\r",
  "egoslhoHY+SbXVzwHRoVYfbPKf6zfmcl/4/NTpLHO7OsDSf2wygU4OTHDe5IFDsw\r",
  "pHRXJm/BJlGJqgLu6sMpjKu81I0/F5eebdWAkrtDVpYwluXVH96wzDRHmho=\r",
  "-----END CERTIFICATE-----",
].join("\n") + "\n";

export const MCP_PIN_TEST_KEY = [
  "-----BEGIN PRIVATE KEY-----\r",
  "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCt1SKfQwuf93kH\r",
  "f/yW2vwJpTb5VhWtmiTmC1fD6Ug9Nr+2uFAinPiE6sagJ5lFU6GRxWuI5Vl2QrFk\r",
  "zxWXmEBd8NldmMH1+ymP5KduXXtK/rQQscrEOGJG4mNj/QOAJ4dDc7nYZbqVz58t\r",
  "a8KgttR41JF+PY7bAkrg1KA79XQz9f/2H277IeAEjUj7OMJmrwJD13apWHLdLb/B\r",
  "+kKRj1Vk6aoRRuqDPyXUame9zE4npmaW+7/L5nc7Jh0alSgXv+2hE88jO85HuZxJ\r",
  "8cbyw0dAPpqlSLQgI7xB+p9Sr9c90XP1RznVcRms0yHAwX67CkDLdN0IN3S5zOg9\r",
  "f76HdglhAgMBAAECggEADuUN1+anRtguGynoy0ZNRUhOSxQIvHzSP5HmPcet5Gze\r",
  "BXqKh0S6+KyjQ1LRS8LsO7DWU38PaNYzHAewenJVxZbfESmHKRwRxh4aCJdi+pyT\r",
  "ckDBtol8RkWcrZMe6yq36NwwJu4kjDSjl4E9xoaT8xyHsPD2Xia2osglSK3x/Iep\r",
  "4x6pxlAtPOHD3NVlvuRuHiRM3kbKKMlwy4No9KeZdFkcjtmjJk/8lNmfl4ZzXMgQ\r",
  "Yc6ENuBEt4xcv0BEo4uMh7AAmiePE6GI9/OaqjJPry5A7KLtKm2fyiydDGr4Rum9\r",
  "7gd+9xKM86YgXU7L3JxVdI5Bm8JjN/sazB94l9AEqQKBgQDgxXhtnyGescbDDsBw\r",
  "LncTbgfU9oFAxBKjqu4LTNUNbpMnaKbQpH+uIKUgm9/452Tp2ZIT6hKsFNXcc0Az\r",
  "z3HkLlRGqx7i/+UK95zz/NPlbr7EE/RJOXRzOFGVkHJbRNIRphmiKo1YkSuv7b3C\r",
  "RyM3JlSovo066SJaAYPUeY5qxQKBgQDF++eV7p1Tn9G6BsMyLkWzObib83RdFYuj\r",
  "5ir9QTErfrBeavs7T6+tF+VCtCUkEtp5NnQtsvx/3ogJ9y3A4+8eefMaUjjO9jMi\r",
  "ubjLIOz+gUo4xPzlvrDTSvg8v2PcTj8ZvlNFcj7oGXwuT7DTkfV8cN9HgJ8gSrDb\r",
  "W+gBVj997QKBgQDQ43QaHGt4OitIF6uMFgKf0gABUN2qPQ49gJsdcVgG1Z54X2+4\r",
  "M0hdoQUVGwe5IALOuV5il4Sm2+4spAckn0NvFgdIbbuUptBLsvbwYSTj8lnji8/Z\r",
  "RUYN1mcrokREwd6gfEcSSI13o+J/62gQ51+43yyKbhx+hS9hikrj6dwLKQKBgQC/\r",
  "KzJ9ym6tXYeUGY2HObjhix2fsB8u9mvkcY4XBkjlF6pTMPevWI1oFMexdeLbBz1f\r",
  "h1389nPrQEOZY8wREcZFZjl/s97YsE/F+xDdSsisIsk5MbSEXnG9RAmYFrHk+sTh\r",
  "Ja6gQuVNFbabvSUf1TL12sMt9pswAg7tcLv/9njOLQKBgA9B2JPkXlWyGd17bZFG\r",
  "x0LG4HUQadgXWMteN2LvH9eL3vHlVyNxRQ3dlERUJD5Nh9wKaZD2cCFBf2uQUF76\r",
  "JhTpXMm9cViacocZlYjXnHysVqWojDlmlKzdhBXE1Q70iFBiOI3Nqd6Xdkj6M2yU\r",
  "pG+b1hwOtxeknh8fEye+j9DQ\r",
  "-----END PRIVATE KEY-----",
].join("\n") + "\n";
