#!/usr/bin/env python3
"""Print one secret from the owner's Infisical, using this job's GitHub OIDC token.

Usage: python3 -I .github/tools/read-infisical-secret.py NAME

Reads INFISICAL_URL, INFISICAL_CA_CERTS, INFISICAL_IDENTITY_ID, INFISICAL_PROJECT_ID and INFISICAL_ENVIRONMENT from the environment, and
REPOSITORY_FOLDER (the folder named after the repository). The value goes to stdout and nowhere else; diagnostics go to stderr and are
status codes and names only: never a token, a value, an address or the server's text.
"""
import json
import os
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

SETTINGS = ('INFISICAL_URL', 'INFISICAL_CA_CERTS', 'INFISICAL_IDENTITY_ID', 'INFISICAL_PROJECT_ID', 'INFISICAL_ENVIRONMENT', 'REPOSITORY_FOLDER',
            'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN')


def fail(message):
    print('read-infisical-secret: ' + message, file=sys.stderr)
    sys.exit(1)


def call(url, data=None, headers=None, tls=None):
    request = urllib.request.Request(url, data=data, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=20, context=tls) as answer:
            return answer.status, json.load(answer)
    except urllib.error.HTTPError as error:
        return error.code, {}
    except (urllib.error.URLError, OSError, ValueError):
        return 0, {}


def main():
    if len(sys.argv) != 2:
        fail('one argument: the secret name')
    name = sys.argv[1]
    missing = [setting for setting in SETTINGS if not os.environ.get(setting)]
    if missing:
        fail('missing settings: ' + ', '.join(missing))
    base = os.environ['INFISICAL_URL'].rstrip('/')
    if not base.startswith('https://'):
        fail('INFISICAL_URL is not an https address')
    context = ssl.create_default_context(cadata=os.environ['INFISICAL_CA_CERTS'])

    # 1. GitHub's token for this job, for the audience the trust names: the Infisical address.
    request_url = os.environ['ACTIONS_ID_TOKEN_REQUEST_URL']
    separator = '&' if '?' in request_url else '?'
    status, minted = call(request_url + separator + urllib.parse.urlencode({'audience': base}),
                          headers={'Authorization': 'bearer ' + os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN']})
    if status != 200 or not minted.get('value'):
        fail('GitHub gave no OIDC token (status %d)' % status)

    # 2. The Infisical login with it, as the machine identity of the project.
    status, login = call(base + '/api/v1/auth/oidc-auth/login',
                         data=json.dumps({'identityId': os.environ['INFISICAL_IDENTITY_ID'], 'jwt': minted['value']}).encode(),
                         headers={'content-type': 'application/json'}, tls=context)
    if status != 200 or not login.get('accessToken'):
        fail('Infisical refused the OIDC login (status %d)' % status)
    token = login['accessToken']

    # 3. The secret: the repository's folder wins over /shared, as everywhere else.
    value = None
    for folder in ('/shared', os.environ['REPOSITORY_FOLDER']):
        query = urllib.parse.urlencode({'projectId': os.environ['INFISICAL_PROJECT_ID'], 'environment': os.environ['INFISICAL_ENVIRONMENT'],
                                        'secretPath': folder})
        status, listed = call(base + '/api/v4/secrets?' + query, headers={'Authorization': 'Bearer ' + token}, tls=context)
        if status != 200:
            fail('Infisical refused to list %s (status %d)' % (folder, status))
        for item in listed.get('secrets', []):
            if item.get('secretKey') == name and item.get('secretValue'):
                value = item['secretValue']
    if value is None:
        fail('%s is in neither /shared nor %s' % (name, os.environ['REPOSITORY_FOLDER']))
    sys.stdout.write(value)


main()
