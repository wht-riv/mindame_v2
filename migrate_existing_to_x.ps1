param(
    [switch]$Apply
)

$ErrorActionPreference = "Stop"

if (-not ("Pkcs8RsaExporter" -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Security.Cryptography;

public class Pkcs8RsaExporter {
    public static RSACryptoServiceProvider DecodePkcs8(byte[] pkcs8) {
        using (var mem = new MemoryStream(pkcs8))
        using (var bin = new BinaryReader(mem)) {
            byte b = bin.ReadByte();
            if (b != 0x30) throw new Exception("Not a sequence");
            ReadLength(bin);

            ReadInteger(bin); // version
            b = bin.ReadByte();
            if (b != 0x30) throw new Exception("Expected AlgorithmIdentifier");
            int algLen = ReadLength(bin);
            bin.ReadBytes(algLen);

            b = bin.ReadByte();
            if (b != 0x04) throw new Exception("Expected Octet String");
            int octetLen = ReadLength(bin);
            byte[] pkcs1 = bin.ReadBytes(octetLen);

            return DecodePkcs1(pkcs1);
        }
    }

    private static RSACryptoServiceProvider DecodePkcs1(byte[] pkcs1) {
        using (var mem = new MemoryStream(pkcs1))
        using (var bin = new BinaryReader(mem)) {
            byte b = bin.ReadByte();
            if (b != 0x30) throw new Exception("Not a sequence");
            ReadLength(bin);

            ReadInteger(bin); // version
            byte[] modulus = ReadBytes(bin);
            byte[] exponent = ReadBytes(bin);
            byte[] d = ReadBytes(bin);
            byte[] p = ReadBytes(bin);
            byte[] q = ReadBytes(bin);
            byte[] dp = ReadBytes(bin);
            byte[] dq = ReadBytes(bin);
            byte[] iq = ReadBytes(bin);

            CspParameters csp = new CspParameters();
            csp.Flags = CspProviderFlags.UseMachineKeyStore;
            RSACryptoServiceProvider rsa = new RSACryptoServiceProvider(csp);
            RSAParameters rsaParams = new RSAParameters();
            rsaParams.Modulus = Align(modulus, 256);
            rsaParams.Exponent = exponent;
            rsaParams.D = Align(d, 256);
            rsaParams.P = Align(p, 128);
            rsaParams.Q = Align(q, 128);
            rsaParams.DP = Align(dp, 128);
            rsaParams.DQ = Align(dq, 128);
            rsaParams.InverseQ = Align(iq, 128);
            rsa.ImportParameters(rsaParams);
            return rsa;
        }
    }

    private static byte[] Align(byte[] input, int length) {
        if (input.Length == length) return input;
        if (input.Length > length) {
            byte[] res = new byte[length];
            Buffer.BlockCopy(input, input.Length - length, res, 0, length);
            return res;
        } else {
            byte[] res = new byte[length];
            Buffer.BlockCopy(input, 0, res, length - input.Length, input.Length);
            return res;
        }
    }

    private static int ReadLength(BinaryReader bin) {
        byte b = bin.ReadByte();
        if ((b & 0x80) == 0) return b;
        int count = b & 0x7F;
        int len = 0;
        for (int i = 0; i < count; i++) {
            len = (len << 8) | bin.ReadByte();
        }
        return len;
    }

    private static int ReadInteger(BinaryReader bin) {
        byte b = bin.ReadByte();
        if (b != 0x02) throw new Exception("Expected Integer");
        int len = ReadLength(bin);
        int val = 0;
        for (int i = 0; i < len; i++) {
            val = (val << 8) | bin.ReadByte();
        }
        return val;
    }

    private static byte[] ReadBytes(BinaryReader bin) {
        byte b = bin.ReadByte();
        if (b != 0x02) throw new Exception("Expected Integer bytes");
        int len = ReadLength(bin);
        byte[] bytes = bin.ReadBytes(len);
        if (bytes.Length > 0 && bytes[0] == 0x00) {
            byte[] trimmed = new byte[bytes.Length - 1];
            Buffer.BlockCopy(bytes, 1, trimmed, 0, trimmed.Length);
            return trimmed;
        }
        return bytes;
    }
}
'@
}

function Base64UrlEncode([byte[]]$bytes) {
    [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}

function Get-AccessToken($sa) {
    $headerJson = '{"alg":"RS256","typ":"JWT"}'
    $headerBase64 = Base64UrlEncode ([System.Text.Encoding]::UTF8.GetBytes($headerJson))

    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $exp = $now + 3600

    $claimsObj = @{
        iss = $sa.client_email
        scope = "https://www.googleapis.com/auth/datastore"
        aud = "https://oauth2.googleapis.com/token"
        exp = $exp
        iat = $now
    }
    $claimsJson = $claimsObj | ConvertTo-Json -Compress
    $claimsBase64 = Base64UrlEncode ([System.Text.Encoding]::UTF8.GetBytes($claimsJson))

    $unsignedToken = "$headerBase64.$claimsBase64"
    $unsignedBytes = [System.Text.Encoding]::UTF8.GetBytes($unsignedToken)

    $pkcs8Pem = $sa.private_key
    $pkcs8Base64 = $pkcs8Pem.Replace("-----BEGIN PRIVATE KEY-----", "").Replace("-----END PRIVATE KEY-----", "").Replace("`r", "").Replace("`n", "").Trim()
    $pkcs8Bytes = [Convert]::FromBase64String($pkcs8Base64)

    $rsa = [Pkcs8RsaExporter]::DecodePkcs8($pkcs8Bytes)

    $hasher = [System.Security.Cryptography.SHA256]::Create()
    $hash = $hasher.ComputeHash($unsignedBytes)
    $sigBytes = $rsa.SignHash($hash, "2.16.840.1.101.3.4.2.1")
    $sigBase64 = Base64UrlEncode $sigBytes

    $jwt = "$unsignedToken.$sigBase64"
    $body = @{
        grant_type = "urn:ietf:params:oauth:grant-type:jwt-bearer"
        assertion = $jwt
    }
    $tokenResponse = Invoke-RestMethod -Uri "https://oauth2.googleapis.com/token" -Method Post -Body $body -ContentType "application/x-www-form-urlencoded"
    return $tokenResponse.access_token
}

function Get-FsString($fields, $name) {
    if ($null -eq $fields -or $null -eq $fields.$name) { return "" }
    $f = $fields.$name
    if ($null -ne $f.stringValue) { return $f.stringValue.Trim() }
    return ""
}

function Get-AllDocuments($baseApi, $collectionName, $headers) {
    $docs = @()
    $pageToken = ""
    do {
        $url = "$baseApi/${collectionName}?pageSize=100"
        if ($pageToken) { $url += "&pageToken=$pageToken" }
        $resp = Invoke-RestMethod -Uri $url -Method Get -Headers $headers
        if ($resp.documents) { $docs += $resp.documents }
        $pageToken = $resp.nextPageToken
    } while ($pageToken)
    return $docs
}

function Invoke-MigrateCollection($baseApi, $collectionName, $headers, [bool]$applyChanges) {
    $docs = Get-AllDocuments $baseApi $collectionName $headers
    $targets = @()
    $isParticipant = ($collectionName -eq "participantsV4")

    foreach ($d in $docs) {
        $cid = Get-FsString $d.fields "communityId"
        if ([string]::IsNullOrWhiteSpace($cid)) {
            $phase = Get-FsString $d.fields "studyPhase"
            if ([string]::IsNullOrWhiteSpace($phase)) { $phase = "pilot" }
            $cohort = Get-FsString $d.fields "cohortId"
            if ([string]::IsNullOrWhiteSpace($cohort)) { $cohort = "seminar_pilot" }
            $docId = $d.name.Split('/')[-1]
            $targets += [PSCustomObject]@{
                Name = $d.name
                Id = $docId
                CommunityId = "community_x"
                StudyPhase = $phase
                CohortId = $cohort
            }
        }
    }

    Write-Host "[$collectionName] total=$($docs.Count), target(missing communityId)=$($targets.Count)"
    foreach ($t in $targets) {
        $extraPreview = if ($isParticipant) { ", updatedAt=<nowUtc>" } else { "" }
        Write-Host "  - $collectionName/$($t.Id) -> communityId=$($t.CommunityId), studyPhase=$($t.StudyPhase), cohortId=$($t.CohortId)$extraPreview"
        if ($applyChanges) {
            $mask = "updateMask.fieldPaths=communityId&updateMask.fieldPaths=studyPhase&updateMask.fieldPaths=cohortId"
            $fieldsObj = @{
                communityId = @{ stringValue = $t.CommunityId }
                studyPhase = @{ stringValue = $t.StudyPhase }
                cohortId = @{ stringValue = $t.CohortId }
            }
            if ($isParticipant) {
                $mask += "&updateMask.fieldPaths=updatedAt"
                $fieldsObj.updatedAt = @{ timestampValue = ([DateTimeOffset]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")) }
            }
            $patchUrl = "https://firestore.googleapis.com/v1/$($t.Name)?$mask"
            $payload = @{ fields = $fieldsObj } | ConvertTo-Json -Depth 4 -Compress
            Invoke-RestMethod -Uri $patchUrl -Method Patch -Headers $headers -ContentType "application/json; charset=utf-8" -Body $payload | Out-Null
        }
    }
    return $targets.Count
}

if (-not (Test-Path "serviceAccountKey.json")) {
    Write-Error "serviceAccountKey.json not found."
    exit 1
}

if ($Apply) {
    Write-Host "MODE: APPLY (updating Firestore)"
} else {
    Write-Host "MODE: DRY-RUN (read-only preview; pass -Apply to update Firestore)"
}
Write-Host "NOTE: Run export_firestore.ps1 or npm run export before applying migration."

$sa = Get-Content serviceAccountKey.json -Raw | ConvertFrom-Json
$token = Get-AccessToken $sa
$headers = @{ Authorization = "Bearer $token" }
$baseApi = "https://firestore.googleapis.com/v1/projects/$($sa.project_id)/databases/(default)/documents"

$partCount = Invoke-MigrateCollection $baseApi "participantsV4" $headers $Apply.IsPresent
$postCount = Invoke-MigrateCollection $baseApi "publicPostsV4" $headers $Apply.IsPresent
Write-Host ("Done. participantsV4=" + $partCount + ", publicPostsV4=" + $postCount + ", applied=" + $Apply.IsPresent)
