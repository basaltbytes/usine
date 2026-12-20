use usine_rune_core::api::types::SetupGitHubAccount;

const CHANGE_REGISTRY: &str =
    "https://docs.usine.dev/guides/fix-github-access/#change-the-registry";

pub(super) struct Guidance {
    pub hint: String,
    pub link: Option<&'static str>,
    pub warning: Option<String>,
}

fn list(items: &[&str]) -> String {
    match items {
        [] => String::new(),
        [one] => (*one).into(),
        [a, b] => format!("{a} and {b}"),
        [a, b, c] => format!("{a}, {b}, and {c}"),
        [a, b, rest @ ..] => format!("{a}, {b}, and {} more", rest.len()),
    }
}

pub(super) fn guidance(owners: &[SetupGitHubAccount], repositories: &[String]) -> Guidance {
    let Some(owner) = owners.first() else {
        return Guidance {
            hint: "Leave this blank to create the App on your personal account.".into(),
            link: None,
            warning: None,
        };
    };
    let login = &owner.login;
    let owned: Vec<_> = repositories
        .iter()
        .map(String::as_str)
        .filter(|repo| {
            repo.split_once('/')
                .is_some_and(|(name, _)| name.eq_ignore_ascii_case(login))
        })
        .collect();
    let repos = list(&owned);
    let hint = match owner.account_type.as_str() {
        "Organization" => format!(
            "{login} owns {repos}, so the App must belong to {login}. An owner of {login}, or a GitHub App manager in {login}, can create it there; only an owner can install it."
        ),
        "User" => format!(
            "{login} owns {repos}. Leave this blank and sign in to GitHub as {login} to create the App."
        ),
        "Missing" => format!(
            "GitHub has no account named {login}. Correct {repos} in the registry before you create the App."
        ),
        _ => format!(
            "Enter {login} if it's an organization; leave this blank if it's your personal account."
        ),
    };
    let warning = (owners.len() > 1).then(|| {
        let names: Vec<_> = owners.iter().map(|account| account.login.as_str()).collect();
        format!("The registry has repositories on {}. usine works with one App installation, which covers one account, so keep the repositories of one account.", list(&names))
    });
    Guidance {
        hint,
        link: (owner.account_type == "Missing").then_some(CHANGE_REGISTRY),
        warning,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(login: &str, kind: &str) -> SetupGitHubAccount {
        SetupGitHubAccount {
            login: login.into(),
            account_type: kind.into(),
        }
    }

    #[test]
    fn empty_registry_allows_a_personal_app() {
        let result = guidance(&[], &[]);
        assert_eq!(
            result.hint,
            "Leave this blank to create the App on your personal account."
        );
        assert_eq!(result.link, None);
        assert_eq!(result.warning, None);
    }

    #[test]
    fn organization_instructions_include_repositories_regardless_of_login_case() {
        let result = guidance(
            &[account("Humans-Connexion", "Organization")],
            &[
                "humans-connexion/OSports_Odoo".into(),
                "Humans-Connexion/web".into(),
            ],
        );
        assert_eq!(
            result.hint,
            "Humans-Connexion owns humans-connexion/OSports_Odoo and Humans-Connexion/web, so the App must belong to Humans-Connexion. An owner of Humans-Connexion, or a GitHub App manager in Humans-Connexion, can create it there; only an owner can install it."
        );
        assert_eq!(result.link, None);
        assert_eq!(result.warning, None);
    }

    #[test]
    fn personal_owner_must_create_the_app_while_signed_in() {
        let result = guidance(
            &[account("andril-huco", "User")],
            &["andril-huco/odoo".into()],
        );
        assert_eq!(
            result.hint,
            "andril-huco owns andril-huco/odoo. Leave this blank and sign in to GitHub as andril-huco to create the App."
        );
    }

    #[test]
    fn unknown_account_type_keeps_both_choices_open() {
        let result = guidance(&[account("acme", "Unknown")], &["acme/app".into()]);
        assert_eq!(
            result.hint,
            "Enter acme if it's an organization; leave this blank if it's your personal account."
        );
        assert_eq!(result.link, None);
    }

    #[test]
    fn missing_owner_links_to_registry_repair() {
        let result = guidance(
            &[account("YOUR_ORG", "Missing")],
            &["YOUR_ORG/YOUR_REPO".into()],
        );
        assert_eq!(
            result.hint,
            "GitHub has no account named YOUR_ORG. Correct YOUR_ORG/YOUR_REPO in the registry before you create the App."
        );
        assert_eq!(
            result.link,
            Some("https://docs.usine.dev/guides/fix-github-access/#change-the-registry")
        );
        assert_eq!(result.warning, None);
    }

    #[test]
    fn multiple_accounts_warn_and_limit_instructions_to_the_first_owners_repositories() {
        let humans = account("Humans-Connexion", "Organization");
        let acme = account("acme", "Unknown");
        let result = guidance(
            &[
                humans.clone(),
                account("andril-huco", "User"),
                acme.clone(),
                account("b", "User"),
            ],
            &[
                "Humans-Connexion/OSports_Odoo".into(),
                "andril-huco/odoo".into(),
                "acme/app".into(),
                "b/c".into(),
            ],
        );
        assert_eq!(
            result.hint,
            "Humans-Connexion owns Humans-Connexion/OSports_Odoo, so the App must belong to Humans-Connexion. An owner of Humans-Connexion, or a GitHub App manager in Humans-Connexion, can create it there; only an owner can install it."
        );
        assert_eq!(
            result.warning.as_deref(),
            Some(
                "The registry has repositories on Humans-Connexion, andril-huco, and 2 more. usine works with one App installation, which covers one account, so keep the repositories of one account."
            )
        );
        let two = guidance(&[humans, acme], &["acme/app".into()]);
        assert_eq!(
            two.warning.as_deref(),
            Some(
                "The registry has repositories on Humans-Connexion and acme. usine works with one App installation, which covers one account, so keep the repositories of one account."
            )
        );
    }
}
