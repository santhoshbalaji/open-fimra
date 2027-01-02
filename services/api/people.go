package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/text/unicode/norm"
)

// People are the accounts of a state workspace. The state administrator adds
// them with a name, a user ID, a role and a unit, one by one or from a sheet,
// and gets a first password to hand over. No email is needed. The account is
// made in the sign-in server and the role here, so it works at the first
// sign-in. Passwords are returned once and never stored, logged or audited.

// accountRoles are the roles an administrator can give, in plain words.
var accountRoles = []struct {
	Slug  string `json:"slug"`
	Label string `json:"label"`
}{
	{"state_admin", "State administrator"},
	{"division_officer", "Division officer"},
	{"range_officer", "Range officer"},
	{"field_staff", "Field staff"},
	{"district_liaison", "District liaison"},
	{"community_caller", "Community caller"},
}

var roleLabels = func() map[string]string {
	labels := map[string]string{}
	for _, role := range accountRoles {
		labels[role.Slug] = role.Label
	}
	return labels
}()

const (
	maxPeopleRows = 500
	// Letters and digits that cannot be mistaken for each other: no 0, o, 1, i or l.
	passwordLetters = "abcdefghjkmnpqrstuvwxyz23456789"
)

var (
	userIDPattern = regexp.MustCompile(`^[a-z][a-z0-9]*(\.[a-z0-9]+)*$`)
	phonePattern  = regexp.MustCompile(`^\+?[0-9][0-9 ]{5,19}$`)
)

// newPassword makes a first password such as "k7mp-2wqa-9tcx": 12 random
// characters from 31, about 59 bits, in groups that are easy to read out.
func newPassword() (string, error) {
	var b strings.Builder
	for i := range 12 {
		if i > 0 && i%4 == 0 {
			b.WriteByte('-')
		}
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(passwordLetters))))
		if err != nil {
			return "", err
		}
		b.WriteByte(passwordLetters[n.Int64()])
	}
	return b.String(), nil
}

// suggestUserID turns a name into a plain user ID, such as "asha.example".
func suggestUserID(name string) string {
	var words []string
	for _, word := range strings.FieldsFunc(norm.NFKD.String(strings.ToLower(name)), func(r rune) bool {
		return unicode.IsSpace(r) || r == '.' || r == '-' || r == '_'
	}) {
		word = strings.Map(func(r rune) rune {
			if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
				return r
			}
			return -1
		}, word)
		if word != "" {
			words = append(words, word)
		}
	}
	id := strings.Join(words, ".")
	if len(id) > 36 {
		id = strings.TrimRight(id[:36], ".")
	}
	if id == "" || id[0] < 'a' || id[0] > 'z' {
		id = "user" + id
	}
	if len(id) < 3 {
		id += ".user"
	}
	return id
}

type person struct {
	ID         string       `json:"id"`
	Name       string       `json:"name"`
	UserID     string       `json:"userId"`
	Phone      *string      `json:"phone"`
	Roles      []personRole `json:"roles"`
	Stopped    bool         `json:"stopped"`
	LastSeenAt *time.Time   `json:"lastSeenAt"`
	Self       bool         `json:"self"`
}

type personRole struct {
	Role     string `json:"role"`
	Label    string `json:"label"`
	UnitPath string `json:"unitPath"`
	UnitName string `json:"unitName"`
	Level    string `json:"level"`
}

type peopleUnit struct {
	Path  string `json:"path"`
	Code  string `json:"code"`
	Name  string `json:"name"`
	Level string `json:"level"`
	Depth int    `json:"depth"`
}

// personRequest is one person to add. UserID may be empty; one is suggested.
type personRequest struct {
	Name     string `json:"name"`
	UserID   string `json:"userId"`
	Role     string `json:"role"`
	UnitPath string `json:"unitPath"`
	Phone    string `json:"phone"`
}

type peopleContext struct {
	setupContext
	callerID pgtype.UUID
	subject  string
}

func (a api) peopleError(w http.ResponseWriter, err error) {
	a.writeProblem(w, err, "The person was not found.", "Could not handle people")
}

// peopleAdmin allows a state administrator at the workspace root.
func (a api) peopleAdmin(w http.ResponseWriter, r *http.Request) (peopleContext, bool) {
	s, ok := a.setupAdmin(w, r)
	if !ok {
		return peopleContext{}, false
	}
	p := peopleContext{setupContext: s, subject: r.Context().Value(identityKey{}).(identity).Subject}
	if err := a.pool.QueryRow(r.Context(), `SELECT id FROM users WHERE oidc_subject = $1`, p.subject).Scan(&p.callerID); err != nil {
		a.peopleError(w, err)
		return p, false
	}
	return p, true
}

func (a api) loadPeople(ctx context.Context, p peopleContext) ([]person, error) {
	rows, err := a.pool.Query(ctx, `
SELECT u.id::text, u.display_name, u.username, u.phone, u.stopped_at IS NOT NULL, u.last_seen_at, u.id = $2,
       array_agg(a.role_slug ORDER BY a.unit_path, a.role_slug), array_agg(a.unit_path::text ORDER BY a.unit_path, a.role_slug),
       array_agg(un.name ORDER BY a.unit_path, a.role_slug), array_agg(COALESCE(l.labels->>'en', l.slug) ORDER BY a.unit_path, a.role_slug)
FROM users u
JOIN role_assignments a ON a.user_id = u.id AND a.workspace_id = $1
JOIN units un ON un.hierarchy_id = a.hierarchy_id AND un.current_path = a.unit_path
JOIN hierarchy_levels l ON (l.hierarchy_id, l.depth) = (un.hierarchy_id, un.depth)
GROUP BY u.id ORDER BY lower(u.display_name), u.username`, p.workspaceID, p.callerID)
	if err != nil {
		return nil, err
	}
	list := []person{}
	for rows.Next() {
		var item person
		var roles, paths, names, levels []string
		if err := rows.Scan(&item.ID, &item.Name, &item.UserID, &item.Phone, &item.Stopped, &item.LastSeenAt, &item.Self,
			&roles, &paths, &names, &levels); err != nil {
			return nil, err
		}
		for i, role := range roles {
			label := roleLabels[role]
			if label == "" {
				label = strings.ReplaceAll(role, "_", " ")
			}
			item.Roles = append(item.Roles, personRole{Role: role, Label: label, UnitPath: paths[i], UnitName: names[i], Level: levels[i]})
		}
		list = append(list, item)
	}
	return list, rows.Err()
}

func (a api) loadPeopleUnits(ctx context.Context, p peopleContext) ([]peopleUnit, error) {
	rows, err := a.pool.Query(ctx, `
SELECT u.path::text, u.code, u.name, COALESCE(l.labels->>'en', l.slug), u.depth
FROM units u JOIN hierarchy_levels l ON (l.hierarchy_id, l.depth) = (u.hierarchy_id, u.depth)
WHERE u.hierarchy_id = $1 AND u.valid_to IS NULL ORDER BY u.path`, p.hierarchyID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[peopleUnit])
}

// people lists the workspace's people, with what the page needs to add more.
func (a api) people(w http.ResponseWriter, r *http.Request) {
	p, ok := a.peopleAdmin(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	list, err := a.loadPeople(ctx, p)
	var units []peopleUnit
	if err == nil {
		units, err = a.loadPeopleUnits(ctx, p)
	}
	if err != nil {
		a.peopleError(w, err)
		return
	}
	admins := 0
	for _, item := range list {
		for _, role := range item.Roles {
			if role.Role == "state_admin" && !strings.Contains(role.UnitPath, ".") && !item.Stopped {
				admins++
				break
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"people": list, "units": units, "roles": accountRoles, "accounts": a.accounts != nil,
		"activeAdmins": admins, "maxRows": maxPeopleRows,
	})
}

// checkedPerson is a row after the check, with its problems in plain words.
type checkedPerson struct {
	Row      int      `json:"row"`
	Name     string   `json:"name"`
	UserID   string   `json:"userId"`
	Role     string   `json:"role"`
	UnitPath string   `json:"unitPath"`
	UnitName string   `json:"unitName"`
	Phone    string   `json:"phone"`
	Problems []string `json:"problems"`
}

// checkPeople checks rows before they are added. A role may be its plain name
// and a unit its code, name or path, as people write them in a sheet. Empty
// user IDs get a suggestion that is free in the workspace and the realm.
func (a api) checkPeople(ctx context.Context, p peopleContext, rows []personRequest, firstRow int) ([]checkedPerson, error) {
	units, err := a.loadPeopleUnits(ctx, p)
	if err != nil {
		return nil, err
	}
	byKey := map[string][]peopleUnit{}
	for _, unit := range units {
		for _, key := range []string{unit.Path, unit.Code, unit.Name} {
			key = strings.ToLower(strings.TrimSpace(key))
			if key != "" && !containsUnit(byKey[key], unit.Path) {
				byKey[key] = append(byKey[key], unit)
			}
		}
	}
	roleNames := []string{}
	for _, role := range accountRoles {
		roleNames = append(roleNames, role.Label)
	}
	taken := map[string]int{}
	checked := make([]checkedPerson, len(rows))
	for i, in := range rows {
		c := checkedPerson{Row: firstRow + i, Name: strings.Join(strings.Fields(in.Name), " "),
			UserID: strings.ToLower(strings.TrimSpace(in.UserID)), Phone: strings.Join(strings.Fields(in.Phone), " "), Problems: []string{}}
		if !plainText(c.Name, 120) {
			c.Problems = append(c.Problems, "Write the person's name, in at most 120 characters.")
		}
		c.Role = matchRole(in.Role)
		if c.Role == "" {
			c.Problems = append(c.Problems, "Choose one of these roles: "+strings.Join(roleNames, ", ")+".")
		}
		switch found := byKey[strings.ToLower(strings.TrimSpace(in.UnitPath))]; {
		case strings.TrimSpace(in.UnitPath) == "":
			c.Problems = append(c.Problems, "Write the unit's name or code.")
		case len(found) == 0:
			c.Problems = append(c.Problems, "No unit has this name or code.")
		case len(found) > 1:
			c.Problems = append(c.Problems, "Several units have this name. Write the unit's code instead.")
		default:
			c.UnitPath, c.UnitName = found[0].Path, found[0].Name
		}
		if c.Phone != "" && !phonePattern.MatchString(c.Phone) {
			c.Problems = append(c.Problems, "Write the phone number with digits only, such as 98765 43210.")
		}
		given := c.UserID != ""
		if !given && c.Name != "" {
			c.UserID = suggestUserID(c.Name)
		}
		if given && (len(c.UserID) < 3 || len(c.UserID) > 40 || !userIDPattern.MatchString(c.UserID)) {
			c.Problems = append(c.Problems, "A user ID has 3 to 40 small letters or numbers, with dots between words, such as asha.example.")
		} else if c.UserID != "" {
			free, err := a.freeUserID(ctx, c.UserID, taken, !given)
			if err != nil {
				return nil, err
			}
			switch {
			case free != "":
				c.UserID = free
				taken[free] = c.Row
			case taken[c.UserID] != 0:
				c.Problems = append(c.Problems, fmt.Sprintf("Row %d has the same user ID.", taken[c.UserID]))
			default:
				c.Problems = append(c.Problems, "This user ID is used already. Leave it empty to get a new one.")
			}
		}
		checked[i] = c
	}
	return checked, nil
}

func containsUnit(units []peopleUnit, path string) bool {
	for _, unit := range units {
		if unit.Path == path {
			return true
		}
	}
	return false
}

func matchRole(value string) string {
	value = strings.ToLower(strings.Join(strings.Fields(value), " "))
	for _, role := range accountRoles {
		if value == role.Slug || value == strings.ToLower(role.Label) {
			return role.Slug
		}
	}
	return ""
}

// freeUserID returns id when nobody has it, in this install or in the realm.
// With next, it tries id2, id3 and so on instead of giving up.
func (a api) freeUserID(ctx context.Context, id string, taken map[string]int, next bool) (string, error) {
	for n := 1; n <= 99; n++ {
		candidate := id
		if n > 1 {
			candidate = id + strconv.Itoa(n)
		}
		used := taken[candidate] != 0
		if !used {
			if err := a.pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM users WHERE username = $1)`, candidate).Scan(&used); err != nil {
				return "", err
			}
		}
		if !used && a.accounts != nil {
			var err error
			if used, err = a.accounts.exists(ctx, candidate); err != nil {
				return "", err
			}
		}
		if !used {
			return candidate, nil
		}
		if !next {
			return "", nil
		}
	}
	return "", nil
}

// addedPerson is a new account with its first password, shown only once.
type addedPerson struct {
	Person   person `json:"person"`
	Password string `json:"password"`
}

// addPerson makes the account and then the local user and role. If the role
// cannot be saved, the account is removed again, so nothing is half made.
func (a api) addPerson(ctx context.Context, p peopleContext, c checkedPerson) (addedPerson, error) {
	password, err := newPassword()
	if err != nil {
		return addedPerson{}, err
	}
	subject, err := a.accounts.create(ctx, c.UserID, c.Name, password)
	if errors.Is(err, errUsernameTaken) {
		return addedPerson{}, problem(http.StatusConflict, "This user ID is used already. Leave it empty to get a new one.")
	}
	if err != nil {
		return addedPerson{}, err
	}
	var id string
	var phone *string
	if c.Phone != "" {
		phone = &c.Phone
	}
	err = pgx.BeginFunc(ctx, a.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO users (oidc_subject, username, display_name, phone, last_seen_at)
VALUES ($1, $2, $3, $4, NULL) RETURNING id::text`, subject, c.UserID, c.Name, phone).Scan(&id); err != nil {
			return err
		}
		if err := grantRole(ctx, tx, p, id, c.Role, c.UnitPath); err != nil {
			return err
		}
		return auditPerson(ctx, tx, p, "person.create", id, map[string]any{"role": c.Role, "unitPath": c.UnitPath})
	})
	if err != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if removeErr := a.accounts.remove(cleanup, subject); removeErr != nil {
			a.logger.Error("Could not remove an account whose role was not saved", "error", removeErr)
		}
		return addedPerson{}, err
	}
	added := addedPerson{Password: password, Person: person{ID: id, Name: c.Name, UserID: c.UserID, Phone: phone,
		Roles: []personRole{{Role: c.Role, Label: roleLabels[c.Role], UnitPath: c.UnitPath, UnitName: c.UnitName}}}}
	return added, nil
}

func grantRole(ctx context.Context, tx pgx.Tx, p peopleContext, user, role, path string) error {
	tag, err := tx.Exec(ctx, `INSERT INTO role_assignments (user_id, workspace_id, hierarchy_id, unit_path, role_slug, granted_by)
SELECT $1, $2, $3, u.path, $5, $6 FROM units u
WHERE u.hierarchy_id = $3 AND u.current_path = $4::ltree`, user, p.workspaceID, p.hierarchyID, path, role, p.callerID)
	if err == nil && tag.RowsAffected() != 1 {
		err = problem(http.StatusUnprocessableEntity, "No unit has this name or code.")
	}
	return err
}

func auditPerson(ctx context.Context, tx pgx.Tx, p peopleContext, action, user string, details map[string]any) error {
	if details == nil {
		details = map[string]any{}
	}
	_, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, actor_kind, actor_id, action, target_type, target_id, details)
VALUES ($1, 'user', $2, $3, 'user', $4, $5)`, p.workspaceID, p.subject, action, user, details)
	return err
}

// requireAccounts answers when accounts are managed elsewhere.
func (a api) requireAccounts(w http.ResponseWriter) bool {
	if a.accounts == nil {
		writeError(w, http.StatusConflict, "Accounts are managed in the sign-in server by your technical administrator.")
		return false
	}
	return true
}

func (a api) addOnePerson(w http.ResponseWriter, r *http.Request) {
	p, ok := a.peopleAdmin(w, r)
	if !ok || !a.requireAccounts(w) {
		return
	}
	var in personRequest
	if !decodeJSON(w, r, 8<<10, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	checked, err := a.checkPeople(ctx, p, []personRequest{in}, 1)
	if err != nil {
		a.peopleError(w, err)
		return
	}
	if len(checked[0].Problems) > 0 {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{"error": checked[0].Problems[0], "problems": checked[0].Problems})
		return
	}
	added, err := a.addPerson(ctx, p, checked[0])
	if err != nil {
		a.peopleError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, added)
}

// peopleCheck reads rows from an uploaded sheet, pasted text or JSON and
// says what is wrong with each. Nothing is saved.
func (a api) peopleCheck(w http.ResponseWriter, r *http.Request) {
	p, ok := a.peopleAdmin(w, r)
	if !ok {
		return
	}
	rows, err := readPeopleUpload(w, r)
	if err != nil {
		a.peopleError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	checked, err := a.checkPeople(ctx, p, rows, 2)
	if err != nil {
		a.peopleError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rows": checked})
}

// peopleBatch adds the rows without problems, after checking them again.
func (a api) peopleBatch(w http.ResponseWriter, r *http.Request) {
	p, ok := a.peopleAdmin(w, r)
	if !ok || !a.requireAccounts(w) {
		return
	}
	var in struct {
		Rows []personRequest `json:"rows"`
	}
	if !decodeJSON(w, r, 1<<20, &in) {
		return
	}
	if len(in.Rows) == 0 || len(in.Rows) > maxPeopleRows {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("Add 1 to %d people at once.", maxPeopleRows))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(5 * time.Minute))
	checked, err := a.checkPeople(ctx, p, in.Rows, 2)
	if err != nil {
		a.peopleError(w, err)
		return
	}
	result := struct {
		Added   []addedPerson   `json:"added"`
		Skipped []checkedPerson `json:"skipped"`
	}{Added: []addedPerson{}, Skipped: []checkedPerson{}}
	for _, c := range checked {
		if len(c.Problems) == 0 {
			added, err := a.addPerson(ctx, p, c)
			var known *apiProblem
			switch {
			case errors.As(err, &known):
				c.Problems = []string{known.message}
			case err != nil:
				a.logger.Error("Could not add a person from a sheet", "error", err)
				c.Problems = []string{"Could not add this person. Try again later."}
			default:
				result.Added = append(result.Added, added)
				continue
			}
		}
		result.Skipped = append(result.Skipped, c)
	}
	writeJSON(w, http.StatusOK, result)
}

// target is the person an action is for, locked against other changes to
// the workspace's people until the transaction ends.
type target struct {
	id, subject string
	self        bool
	rootAdmin   bool
	// otherAdmins counts the other active state administrators at the root.
	otherAdmins int
	stopped     bool
	// elsewhere means the person also has a role in a workspace the caller
	// does not administer, so the shared account is not theirs to change.
	elsewhere bool
}

func lockTarget(ctx context.Context, tx pgx.Tx, p peopleContext, id string) (target, error) {
	var t target
	if !uuidPattern.MatchString(id) {
		return t, pgx.ErrNoRows
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('open-fimra:people:' || $1::text))`, p.workspaceID); err != nil {
		return t, err
	}
	err := tx.QueryRow(ctx, `
WITH admins AS (
    SELECT DISTINCT a.user_id FROM role_assignments a
    JOIN units un ON (un.hierarchy_id, un.current_path) = (a.hierarchy_id, a.unit_path) AND un.depth = 0
    JOIN users u ON u.id = a.user_id AND u.stopped_at IS NULL
    WHERE a.workspace_id = $1 AND a.role_slug = 'state_admin'
)
SELECT u.id::text, u.oidc_subject, u.id = $3, EXISTS (SELECT FROM admins WHERE user_id = u.id),
       (SELECT count(*) FROM admins WHERE user_id <> u.id), u.stopped_at IS NOT NULL,
       EXISTS (SELECT FROM role_assignments o WHERE o.user_id = u.id AND o.workspace_id <> $1 AND NOT EXISTS (
           SELECT FROM role_assignments mine
           JOIN units root ON (root.hierarchy_id, root.current_path) = (mine.hierarchy_id, mine.unit_path) AND root.depth = 0
           WHERE mine.user_id = $3 AND mine.workspace_id = o.workspace_id AND mine.role_slug = 'state_admin'))
FROM users u WHERE u.id = $2::uuid AND EXISTS (SELECT FROM role_assignments a WHERE a.user_id = u.id AND a.workspace_id = $1)
FOR UPDATE OF u`, p.workspaceID, id, p.callerID).Scan(&t.id, &t.subject, &t.self, &t.rootAdmin, &t.otherAdmins, &t.stopped, &t.elsewhere)
	return t, err
}

var (
	errOwnAccount = problem(http.StatusForbidden, "You cannot stop, reset or change the role of your own account here. Ask another state administrator.")
	errElsewhere  = problem(http.StatusForbidden, "This person also works in another workspace, so the account cannot be changed here. Their role and unit here can.")
	errLastAdmin  = problem(http.StatusConflict, "This is the only active state administrator. Add a second one first.")
)

// changePerson changes a name, phone, role or unit. A new role and unit
// replace the person's roles in this workspace.
func (a api) changePerson(w http.ResponseWriter, r *http.Request) {
	p, ok := a.peopleAdmin(w, r)
	if !ok {
		return
	}
	var in struct {
		Name     *string `json:"name"`
		Phone    *string `json:"phone"`
		Role     *string `json:"role"`
		UnitPath *string `json:"unitPath"`
	}
	if !decodeJSON(w, r, 8<<10, &in) {
		return
	}
	if (in.Role == nil) != (in.UnitPath == nil) {
		writeError(w, http.StatusBadRequest, "Send the role and the unit together.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	err := pgx.BeginFunc(ctx, a.pool, func(tx pgx.Tx) error {
		t, err := lockTarget(ctx, tx, p, chi.URLParam(r, "id"))
		if err != nil {
			return err
		}
		details := map[string]any{}
		if in.Phone != nil {
			phone := strings.Join(strings.Fields(*in.Phone), " ")
			if phone != "" && !phonePattern.MatchString(phone) {
				return problem(http.StatusUnprocessableEntity, "Write the phone number with digits only, such as 98765 43210.")
			}
			if _, err := tx.Exec(ctx, `UPDATE users SET phone = NULLIF($2, '') WHERE id = $1::uuid`, t.id, phone); err != nil {
				return err
			}
			details["phone"] = true
		}
		if in.Role != nil {
			role := matchRole(*in.Role)
			if role == "" {
				return problem(http.StatusUnprocessableEntity, "Choose a role from the list.")
			}
			if t.self {
				return errOwnAccount
			}
			root := role == "state_admin" && !strings.Contains(*in.UnitPath, ".")
			if t.rootAdmin && !root && t.otherAdmins == 0 {
				return errLastAdmin
			}
			if _, err := tx.Exec(ctx, `DELETE FROM role_assignments WHERE user_id = $1::uuid AND workspace_id = $2`, t.id, p.workspaceID); err != nil {
				return err
			}
			if err := grantRole(ctx, tx, p, t.id, role, *in.UnitPath); err != nil {
				return err
			}
			details["role"], details["unitPath"] = role, *in.UnitPath
		}
		if in.Name != nil {
			if t.elsewhere {
				return errElsewhere
			}
			name := strings.Join(strings.Fields(*in.Name), " ")
			if !plainText(name, 120) {
				return problem(http.StatusUnprocessableEntity, "Write the person's name, in at most 120 characters.")
			}
			if _, err := tx.Exec(ctx, `UPDATE users SET display_name = $2 WHERE id = $1::uuid`, t.id, name); err != nil {
				return err
			}
			details["name"] = true
			if a.accounts != nil {
				if err := a.accounts.rename(ctx, t.subject, name); err != nil && !errors.Is(err, errAccountNotFound) {
					return err
				}
			}
		}
		return auditPerson(ctx, tx, p, "person.update", t.id, details)
	})
	a.answerPerson(w, r, p, err)
}

// answerPerson returns the changed person, or the problem.
func (a api) answerPerson(w http.ResponseWriter, r *http.Request, p peopleContext, err error) {
	if err != nil {
		a.peopleError(w, err)
		return
	}
	list, err := a.loadPeople(r.Context(), p)
	if err != nil {
		a.peopleError(w, err)
		return
	}
	for _, item := range list {
		if item.ID == chi.URLParam(r, "id") {
			writeJSON(w, http.StatusOK, item)
			return
		}
	}
	writeError(w, http.StatusNotFound, "The person was not found.")
}

// personAction resets a password, stops or starts an account, or ends a
// stopped account's sessions. The sign-in server is changed last, inside the
// transaction, so a failure there leaves nothing changed here.
func (a api) personAction(w http.ResponseWriter, r *http.Request) {
	p, ok := a.peopleAdmin(w, r)
	if !ok || !a.requireAccounts(w) {
		return
	}
	action := chi.URLParam(r, "action")
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	var password string
	err := pgx.BeginFunc(ctx, a.pool, func(tx pgx.Tx) error {
		t, err := lockTarget(ctx, tx, p, chi.URLParam(r, "id"))
		if err != nil {
			return err
		}
		if t.self {
			return errOwnAccount
		}
		if t.elsewhere {
			return errElsewhere
		}
		switch action {
		case "reset":
			if password, err = newPassword(); err != nil {
				return err
			}
			if err := auditPerson(ctx, tx, p, "person.reset_password", t.id, nil); err != nil {
				return err
			}
			err = a.accounts.resetPassword(ctx, t.subject, password)
		case "stop":
			if t.rootAdmin && t.otherAdmins == 0 {
				return errLastAdmin
			}
			if _, err := tx.Exec(ctx, `UPDATE users SET stopped_at = COALESCE(stopped_at, now()) WHERE id = $1::uuid`, t.id); err != nil {
				return err
			}
			if err := auditPerson(ctx, tx, p, "person.stop", t.id, nil); err != nil {
				return err
			}
			err = a.accounts.setEnabled(ctx, t.subject, false)
		case "start":
			if _, err := tx.Exec(ctx, `UPDATE users SET stopped_at = NULL WHERE id = $1::uuid`, t.id); err != nil {
				return err
			}
			if err := auditPerson(ctx, tx, p, "person.start", t.id, nil); err != nil {
				return err
			}
			err = a.accounts.setEnabled(ctx, t.subject, true)
		case "sign-out":
			if !t.stopped {
				return problem(http.StatusConflict, "Stop the account first. Then you can end its sessions.")
			}
			if err := auditPerson(ctx, tx, p, "person.end_sessions", t.id, nil); err != nil {
				return err
			}
			err = a.accounts.endSessions(ctx, t.subject)
		default:
			return pgx.ErrNoRows
		}
		if errors.Is(err, errAccountNotFound) {
			return problem(http.StatusConflict, "This person has no account in the sign-in server. Ask your technical administrator.")
		}
		return err
	})
	if err == nil && password != "" {
		writeJSON(w, http.StatusOK, map[string]string{"password": password})
		return
	}
	a.answerPerson(w, r, p, err)
}
