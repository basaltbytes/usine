param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$Publisher
)
$ErrorActionPreference = 'Stop'
$signature = Get-AuthenticodeSignature -LiteralPath $Path
if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate -or
    [string]::IsNullOrWhiteSpace($Publisher) -or !$signature.SignerCertificate.Subject.Contains($Publisher) -or
    !$signature.TimeStamperCertificate) {
    throw "Expected a valid timestamped signature from $Publisher on $Path. Status $($signature.Status), signer $($signature.SignerCertificate.Subject)"
}
